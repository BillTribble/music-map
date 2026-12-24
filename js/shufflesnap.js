// ShuffleSnap (arXiv:2612.06808, Kyle McDonald): strided windowed exact reassignment
// for 1-to-1 point-to-grid layout. Pure zero-dependency JS shared by Music Map & Groove Explorer.
(function (root) {
  "use strict";

  const DEFAULT_W = 8;
  const DEFAULT_RATIO = Math.SQRT2;
  const DEFAULT_TOL = 1e-12;
  const DEFAULT_SURPLUS = 2.2;
  const MAX_STRIDE1_ROUNDS = 200;
  const MAX_CACHE_ENTRIES = 24;

  // Deterministic Mulberry32 PRNG for reproducible initial cell placements.
  function mulberry32(seed) {
    let a = (seed >>> 0) || 0;
    return function next() {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // Exact dense rectangular linear assignment (Jonker-Volgenant shortest augmenting path,
  // matching scipy.optimize.linear_sum_assignment). Requires nRows <= nCols.
  // cost is a flat Float64Array of length >= nRows * nCols (row-major).
  // Returns Int32Array of length nRows mapping each row i -> assigned col j in [0, nCols - 1].
  function solveLAP(cost, nRows, nCols, scratch) {
    const u = scratch && scratch.u.length > nRows ? scratch.u : new Float64Array(nRows + 1);
    const v = scratch && scratch.v.length > nCols ? scratch.v : new Float64Array(nCols + 1);
    const p = scratch && scratch.p.length > nCols ? scratch.p : new Int32Array(nCols + 1);
    const way = scratch && scratch.way.length > nCols ? scratch.way : new Int32Array(nCols + 1);
    const minv = scratch && scratch.minv.length > nCols ? scratch.minv : new Float64Array(nCols + 1);
    const used = scratch && scratch.used.length > nCols ? scratch.used : new Uint8Array(nCols + 1);

    u.fill(0, 0, nRows + 1);
    v.fill(0, 0, nCols + 1);
    p.fill(0, 0, nCols + 1);
    way.fill(0, 0, nCols + 1);

    for (let i = 1; i <= nRows; i++) {
      p[0] = i;
      let j0 = 0;
      for (let j = 0; j <= nCols; j++) {
        minv[j] = Infinity;
        used[j] = 0;
      }
      do {
        used[j0] = 1;
        const i0 = p[j0];
        const rowOff = (i0 - 1) * nCols;
        let delta = Infinity;
        let j1 = 0;
        for (let j = 1; j <= nCols; j++) {
          if (used[j]) continue;
          const cur = cost[rowOff + (j - 1)] - u[i0] - v[j];
          if (cur < minv[j]) {
            minv[j] = cur;
            way[j] = j0;
          }
          if (minv[j] < delta) {
            delta = minv[j];
            j1 = j;
          }
        }
        for (let j = 0; j <= nCols; j++) {
          if (used[j]) {
            u[p[j]] += delta;
            v[j] -= delta;
          } else {
            minv[j] -= delta;
          }
        }
        j0 = j1;
      } while (p[j0] !== 0);

      do {
        const j1 = way[j0];
        p[j0] = p[j1];
        j0 = j1;
      } while (j0 !== 0);
    }

    const rowToCol = new Int32Array(nRows);
    for (let j = 1; j <= nCols; j++) {
      if (p[j] > 0) rowToCol[p[j] - 1] = j - 1;
    }
    return rowToCol;
  }

  // Per-axis stride schedule (exact match to arXiv:2612.06808 Appendix C).
  function axisStrides(length, w, ratio) {
    let s = 1;
    while (w * s < length) s *= 2;
    const out = [];
    while (s > 1 + 1e-9) {
      out.push(Math.max(1, Math.round(s)));
      s /= ratio;
    }
    return out;
  }

  function buildSchedule(cols, rows, w, ratio) {
    const sx = axisStrides(cols, w, ratio);
    const sy = axisStrides(rows, w, ratio);
    const len = Math.max(sx.length, sy.length);
    const pairs = [];
    for (let i = 0; i < len; i++) {
      const a = i < sx.length ? sx[i] : 1;
      const b = i < sy.length ? sy[i] : 1;
      if (a === 1 && b === 1) continue;
      const prev = pairs.length ? pairs[pairs.length - 1] : null;
      if (!prev || prev[0] !== a || prev[1] !== b) {
        pairs.push([a, b]);
      }
    }
    return pairs;
  }

  /**
   * Core ShuffleSnap solver in grid units (cell (cx, cy) has center (cx, cy)).
   * @param {Float64Array|Array<number>} px - x coordinates in [0, cols - 1], length N
   * @param {Float64Array|Array<number>} py - y coordinates in [0, rows - 1], length N
   * @param {number} cols - grid width (cols * rows >= N)
   * @param {number} rows - grid height
   * @param {Object} [opts] - { w=8, ratio=SQRT2, seed=0, tol=1e-12, maxStride1Rounds=200 }
   * @returns {{ pos: Int32Array, cols: number, rows: number, rounds: number, cost: number }}
   */
  function snapGrid(px, py, cols, rows, opts) {
    const N = px.length;
    const M = cols * rows;
    if (N > M) {
      throw new Error("ShuffleSnap: grid has fewer cells (" + M + ") than points (" + N + ")");
    }
    const w = (opts && opts.w) || DEFAULT_W;
    const ratio = (opts && opts.ratio) || DEFAULT_RATIO;
    const seed = opts && typeof opts.seed === "number" ? opts.seed : 0;
    const tol = opts && typeof opts.tol === "number" ? opts.tol : DEFAULT_TOL;
    const maxS1 = (opts && opts.maxStride1Rounds) || MAX_STRIDE1_ROUNDS;

    // Precompute integer cell coordinates (row-major: cell = cy * cols + cx).
    const cxArr = new Int32Array(M);
    const cyArr = new Int32Array(M);
    for (let y = 0; y < rows; y++) {
      const rowOff = y * cols;
      for (let x = 0; x < cols; x++) {
        cxArr[rowOff + x] = x;
        cyArr[rowOff + x] = y;
      }
    }

    // Deterministic Fisher-Yates shuffle for initial cell assignment.
    const perm = new Int32Array(M);
    for (let c = 0; c < M; c++) perm[c] = c;
    const rng = mulberry32(seed);
    for (let i = M - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = perm[i];
      perm[i] = perm[j];
      perm[j] = tmp;
    }

    const pos = new Int32Array(N);
    const occ = new Int32Array(M);
    occ.fill(-1);
    for (let i = 0; i < N; i++) {
      const cell = perm[i];
      pos[i] = cell;
      occ[cell] = i;
    }

    if (N <= 1) {
      let cost = 0;
      if (N === 1) {
        const dx = px[0] - cxArr[pos[0]];
        const dy = py[0] - cyArr[pos[0]];
        cost = dx * dx + dy * dy;
      }
      return { pos, cols, rows, rounds: 0, cost };
    }

    const maxWin = w * w;
    const winCells = new Int32Array(maxWin);
    const winPts = new Int32Array(maxWin);
    const costBuf = new Float64Array(maxWin * maxWin);
    const scratch = {
      u: new Float64Array(maxWin + 1),
      v: new Float64Array(maxWin + 1),
      p: new Int32Array(maxWin + 1),
      way: new Int32Array(maxWin + 1),
      minv: new Float64Array(maxWin + 1),
      used: new Uint8Array(maxWin + 1),
    };

    function solveWindow(cellCount) {
      let ptCount = 0;
      for (let k = 0; k < cellCount; k++) {
        const pt = occ[winCells[k]];
        if (pt >= 0) winPts[ptCount++] = pt;
      }
      if (ptCount === 0 || cellCount <= 1) return 0;

      let oldCost = 0;
      for (let r = 0; r < ptCount; r++) {
        const pt = winPts[r];
        const curCell = pos[pt];
        const odx = px[pt] - cxArr[curCell];
        const ody = py[pt] - cyArr[curCell];
        oldCost += odx * odx + ody * ody;

        const rowOff = r * cellCount;
        const pxi = px[pt];
        const pyi = py[pt];
        for (let c = 0; c < cellCount; c++) {
          const cell = winCells[c];
          const dx = pxi - cxArr[cell];
          const dy = pyi - cyArr[cell];
          costBuf[rowOff + c] = dx * dx + dy * dy;
        }
      }

      const rowToCol = solveLAP(costBuf, ptCount, cellCount, scratch);
      let newCost = 0;
      for (let r = 0; r < ptCount; r++) {
        newCost += costBuf[r * cellCount + rowToCol[r]];
      }
      if (newCost >= oldCost * (1 - tol)) return 0;

      for (let k = 0; k < cellCount; k++) occ[winCells[k]] = -1;
      for (let r = 0; r < ptCount; r++) {
        const pt = winPts[r];
        const newCell = winCells[rowToCol[r]];
        occ[newCell] = pt;
        pos[pt] = newCell;
      }
      return 1;
    }

    const h = Math.floor(w / 2);
    const shifts = [
      [0, 0],
      [0, h],
      [h, 0],
      [h, h],
    ];

    function oneRound(sx, sy) {
      let moved = 0;
      for (let si = 0; si < 4; si++) {
        const ox = shifts[si][0];
        const oy = shifts[si][1];
        const lxStart0 = ox === 0 ? 0 : ox - w;
        const lyStart0 = oy === 0 ? 0 : oy - w;

        for (let ry = 0; ry < sy; ry++) {
          const ny = Math.ceil((rows - ry) / sy);
          if (ny <= 0) continue;
          for (let rx = 0; rx < sx; rx++) {
            const nx = Math.ceil((cols - rx) / sx);
            if (nx <= 0) continue;

            for (let ly0 = lyStart0; ly0 < ny; ly0 += w) {
              const yLo = ly0 < 0 ? 0 : ly0;
              const yHi = ly0 + w > ny ? ny : ly0 + w;
              for (let lx0 = lxStart0; lx0 < nx; lx0 += w) {
                const xLo = lx0 < 0 ? 0 : lx0;
                const xHi = lx0 + w > nx ? nx : lx0 + w;
                let count = 0;
                for (let ly = yLo; ly < yHi; ly++) {
                  const rowBase = (ry + ly * sy) * cols;
                  for (let lx = xLo; lx < xHi; lx++) {
                    winCells[count++] = rowBase + (rx + lx * sx);
                  }
                }
                if (count > 1) moved += solveWindow(count);
              }
            }
          }
        }
      }
      return moved;
    }

    const sched = buildSchedule(cols, rows, w, ratio);
    let rounds = 0;
    for (let i = 0; i < sched.length; i++) {
      oneRound(sched[i][0], sched[i][1]);
      rounds++;
    }
    for (let r = 0; r < maxS1; r++) {
      rounds++;
      if (!oneRound(1, 1)) break;
    }

    let totalCost = 0;
    for (let i = 0; i < N; i++) {
      const c = pos[i];
      const dx = px[i] - cxArr[c];
      const dy = py[i] - cyArr[c];
      totalCost += dx * dx + dy * dy;
    }

    return { pos, cols, rows, rounds, cost: totalCost };
  }

  /**
   * Choose grid dimensions (cols, rows) for a point count N, mode, and target aspect ratio.
   * - "clustered": surplus empty cells (~2.2 * N) matched to aspectRatio so cluster islands stay distinct.
   * - "compact": tight rectangle (~N cells) matched to aspectRatio.
   */
  function chooseGridDims(N, mode, aspectRatio, surplusFactor) {
    if (N <= 1) return { cols: 1, rows: 1 };
    const ar = Math.max(0.35, Math.min(3.2, Number.isFinite(aspectRatio) && aspectRatio > 0 ? aspectRatio : 1));
    if (mode === "compact") {
      const idealCols = Math.sqrt(N * ar);
      const lo = Math.max(1, Math.floor(idealCols) - 2);
      const hi = Math.max(lo, Math.ceil(idealCols) + 2);
      let bestCols = Math.max(1, Math.round(idealCols));
      let bestRows = Math.max(1, Math.ceil(N / bestCols));
      let bestScore = Infinity;
      for (let c = lo; c <= hi; c++) {
        const r = Math.max(1, Math.ceil(N / c));
        const waste = (c * r - N) / N;
        const arErr = Math.abs(Math.log((c / r) / ar));
        const score = waste + 0.14 * arErr;
        if (score < bestScore) {
          bestScore = score;
          bestCols = c;
          bestRows = r;
        }
      }
      return { cols: bestCols, rows: bestRows };
    }
    // Clustered surplus-cell mode
    const factor = typeof surplusFactor === "number" && surplusFactor > 1 ? surplusFactor : DEFAULT_SURPLUS;
    const targetCells = Math.max(N + 2, Math.ceil(N * factor));
    let cols = Math.max(2, Math.round(Math.sqrt(targetCells * ar)));
    let rows = Math.max(2, Math.ceil(targetCells / cols));
    while (cols * rows < N) cols++;
    return { cols, rows };
  }

  // Fast deterministic FNV-1a signature for memoizing layouts across frames/hovers/re-renders.
  function hashSignature(items, mode, cols, rows, rect) {
    let h = 2166136261 >>> 0;
    const mix = (n) => {
      h ^= n & 0xff;
      h = Math.imul(h, 16777619) >>> 0;
      h ^= (n >>> 8) & 0xff;
      h = Math.imul(h, 16777619) >>> 0;
      h ^= (n >>> 16) & 0xff;
      h = Math.imul(h, 16777619) >>> 0;
      h ^= (n >>> 24) & 0xff;
      h = Math.imul(h, 16777619) >>> 0;
    };
    const mixStr = (s) => {
      for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 16777619) >>> 0;
      }
    };
    mixStr(String(mode));
    mix(cols);
    mix(rows);
    mix(items.length);
    mix(Math.round((rect.x || 0) * 10));
    mix(Math.round((rect.y || 0) * 10));
    mix(Math.round((rect.width || 0) * 10));
    mix(Math.round((rect.height || 0) * 10));
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      mixStr(String(it.id));
      mix(Math.round(it.x * 10));
      mix(Math.round(it.y * 10));
    }
    return mode + ":" + cols + "x" + rows + ":" + items.length + ":" + (h >>> 0).toString(16);
  }

  const layoutCache = new Map();

  /**
   * Snap a list of 2D items ({ id, x, y }) onto a clean square-pitched grid inside their
   * bounding box (or an explicit rect). Memoized by active point-ID signature + mode + grid dims.
   *
   * @param {Array<{id: string, x: number, y: number}>} items
   * @param {Object} [opts] - {
   *   mode: "clustered" | "compact",
   *   rect?: { x, y, width, height },
   *   surplusFactor?: number,
   *   w?: number,
   *   seed?: number,
   *   useCache?: boolean
   * }
   * @returns {{
   *   coords: Map<string, [number, number]>,
   *   cells: Map<string, [number, number]>,
   *   cols: number,
   *   rows: number,
   *   step: number,
   *   rounds: number,
   *   cost: number,
   *   mode: string,
   *   cached: boolean
   * }}
   */
  function layout(items, opts) {
    const mode = opts && opts.mode === "compact" ? "compact" : "clustered";
    const N = items ? items.length : 0;
    if (N === 0) {
      return {
        coords: new Map(),
        cells: new Map(),
        cols: 0,
        rows: 0,
        step: 0,
        rounds: 0,
        cost: 0,
        mode,
        cached: false,
      };
    }
    if (N === 1) {
      const coords = new Map([[items[0].id, [items[0].x, items[0].y]]]);
      const cells = new Map([[items[0].id, [0, 0]]]);
      return { coords, cells, cols: 1, rows: 1, step: 0, rounds: 0, cost: 0, mode, cached: false };
    }

    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < N; i++) {
      const x = items[i].x;
      const y = items[i].y;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const rawW = Math.max(1e-6, maxX - minX);
    const rawH = Math.max(1e-6, maxY - minY);
    const rect = (opts && opts.rect && opts.rect.width > 0 && opts.rect.height > 0)
      ? opts.rect
      : { x: minX, y: minY, width: rawW, height: rawH };

    const ar = rect.width / rect.height;
    const dims = (opts && opts.cols && opts.rows)
      ? { cols: opts.cols, rows: opts.rows }
      : chooseGridDims(N, mode, ar, opts && opts.surplusFactor);
    const cols = dims.cols;
    const rows = dims.rows;

    const useCache = !opts || opts.useCache !== false;
    const sig = useCache ? hashSignature(items, mode, cols, rows, rect) : "";
    if (useCache && layoutCache.has(sig)) {
      const hit = layoutCache.get(sig);
      // Refresh LRU recency
      layoutCache.delete(sig);
      layoutCache.set(sig, hit);
      return { ...hit, cached: true };
    }

    // Use uniform square cell pitch centered within rect so grid lines have equal dx === dy.
    const stepX = cols > 1 ? rect.width / (cols - 1) : rect.width;
    const stepY = rows > 1 ? rect.height / (rows - 1) : rect.height;
    const step = Math.min(stepX, stepY);
    const gridW = (cols - 1) * step;
    const gridH = (rows - 1) * step;
    const originX = rect.x + (rect.width - gridW) * 0.5;
    const originY = rect.y + (rect.height - gridH) * 0.5;

    // Normalize input coordinates into grid cell units [0, cols - 1] x [0, rows - 1].
    // Map raw bounding box cleanly into the grid frame so point cloud fills the lattice.
    const px = new Float64Array(N);
    const py = new Float64Array(N);
    const maxCol = Math.max(0, cols - 1);
    const maxRow = Math.max(0, rows - 1);
    const useDirectRect = Boolean(opts && opts.rect && opts.preserveRectCoords);

    if (useDirectRect) {
      for (let i = 0; i < N; i++) {
        px[i] = step > 0 ? Math.max(0, Math.min(maxCol, (items[i].x - originX) / step)) : 0;
        py[i] = step > 0 ? Math.max(0, Math.min(maxRow, (items[i].y - originY) / step)) : 0;
      }
    } else {
      for (let i = 0; i < N; i++) {
        px[i] = ((items[i].x - minX) / rawW) * maxCol;
        py[i] = ((items[i].y - minY) / rawH) * maxRow;
      }
    }

    const res = snapGrid(px, py, cols, rows, opts);
    const coords = new Map();
    const cells = new Map();
    for (let i = 0; i < N; i++) {
      const cell = res.pos[i];
      const cx = cell % cols;
      const cy = (cell - cx) / cols;
      coords.set(items[i].id, [originX + cx * step, originY + cy * step]);
      cells.set(items[i].id, [cx, cy]);
    }

    const out = {
      coords,
      cells,
      cols,
      rows,
      step,
      rounds: res.rounds,
      cost: res.cost,
      mode,
      cached: false,
    };

    if (useCache) {
      if (layoutCache.size >= MAX_CACHE_ENTRIES) {
        const oldest = layoutCache.keys().next().value;
        layoutCache.delete(oldest);
      }
      layoutCache.set(sig, out);
    }
    return out;
  }

  function clearCache() {
    layoutCache.clear();
  }

  const api = {
    solveLAP,
    axisStrides,
    buildSchedule,
    snapGrid,
    chooseGridDims,
    layout,
    clearCache,
    DEFAULT_W,
    DEFAULT_SURPLUS,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.SHUFFLESNAP = api;
  }
})(typeof window !== "undefined" ? window : typeof globalThis !== "undefined" ? globalThis : this);
