import { RELEASE_ASSET_IDS } from "./releaseAssetMap.js";

export const AUDIO_ROUTE_RE =
  /^\/api\/audio\/([a-zA-Z0-9._-]{1,80})\/([a-zA-Z0-9._%+-]{1,220}\.(?:mp3|m4a|ogg|wav|flac))$/i;

export const AWAKE_AUDIO_ROUTE_RE =
  /^\/api\/awake-audio\/([a-zA-Z0-9._-]{1,80})\/([a-zA-Z0-9._%+-]{1,220}\.(?:mp3|m4a|ogg|wav|flac))$/i;

const GITHUB_REPO = "BillTribble/music-map";
const AWAKE_GITHUB_REPO = "BillTribble/awake-in";
const AWAKE_RELEASE_ASSET_IDS = {
  "v1.0.0/awake-in-0.1-v3.mp3": 621229871,
  "v1.0.0/awake-in-1.0-render.m4a": 621229818,
  "v1.0.0/awake-in-episode-0.1-v2.mp3": 621229962,
  "v1.0.0/awake-in-episode-2v3.m4a": 621229774,
  "v1.0.0/episode-03-daniel-ingram.m4a": 621229748,
  "v1.0.0/episode-04.mp3": 621229716,
  "v1.0.0/episode-05-Liam-04.mp3": 621229719,
  "v1.0.0/episode-06-getting-started-01.mp3": 621229452,
  "v1.0.0/episode-07-James-Kite-01.mp3": 621229448,
  "v1.0.0/episode-08-Lorin-Roche-01.m4a": 621229451,
  "v1.0.0/episode-09-01.mp3": 621229449,
  "v1.0.0/episode-10-retreats.mp3": 621229450,
};
const SIGNED_URL_EXPIRY_BUFFER_MS = 120_000;
const SIGNED_URL_DEFAULT_TTL_MS = 50 * 60 * 1000;
const TAG_CACHE_TTL_MS = 10 * 60 * 1000;

const signedAssetUrlCache = new Map();
const dynamicTagAssetMapCache = new Map();

function isAudioOriginAllowed(origin, env, isOriginAllowed) {
  if (!origin) return true;
  if (typeof isOriginAllowed === "function" && isOriginAllowed(origin, env)) return true;
  return /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin);
}

function audioMimeFromAsset(assetName) {
  const low = String(assetName || "").toLowerCase();
  if (low.endsWith(".mp3")) return "audio/mpeg";
  if (low.endsWith(".m4a")) return "audio/mp4";
  if (low.endsWith(".ogg")) return "audio/ogg";
  if (low.endsWith(".wav")) return "audio/wav";
  if (low.endsWith(".flac")) return "audio/flac";
  return "application/octet-stream";
}

function buildAudioCorsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin || "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Range, If-Range, Content-Type",
    "Access-Control-Expose-Headers":
      "Content-Length, Content-Range, Content-Disposition, Accept-Ranges, Content-Type, ETag",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

async function lookupDynamicAssetId(repo, tag, assetName, token) {
  const now = Date.now();
  const cacheKey = `${repo}:${tag}`;
  let cached = dynamicTagAssetMapCache.get(cacheKey);
  if (!cached || cached.expiresAtMs <= now) {
    const tagUrl = `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`;
    const res = await fetch(tagUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "music-map-audio-stream/1.0",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    if (!res.ok) {
      return null;
    }
    const data = await res.json();
    const assetsByName = new Map();
    if (data && Array.isArray(data.assets)) {
      for (const a of data.assets) {
        if (a && typeof a.name === "string" && a.id) {
          assetsByName.set(a.name, a.id);
        }
      }
    }
    cached = { expiresAtMs: now + TAG_CACHE_TTL_MS, assetsByName };
    dynamicTagAssetMapCache.set(cacheKey, cached);
  }
  return cached.assetsByName.get(assetName) || null;
}

async function resolveSignedAssetUrl(repo, assetMap, tag, assetName, token, forceRefresh = false) {
  const key = `${repo}:${tag}/${assetName}`;
  const mapKey = `${tag}/${assetName}`;
  if (!forceRefresh) {
    const cached = signedAssetUrlCache.get(key);
    if (cached && cached.expiresAtMs - Date.now() > SIGNED_URL_EXPIRY_BUFFER_MS) {
      return cached.url;
    }
  }

  let assetId = (assetMap && assetMap[mapKey]) || null;
  if (!assetId) {
    assetId = await lookupDynamicAssetId(repo, tag, assetName, token);
  }
  if (!assetId) {
    return null;
  }

  const assetUrl = `https://api.github.com/repos/${repo}/releases/assets/${assetId}`;
  const res = await fetch(assetUrl, {
    method: "GET",
    redirect: "manual",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/octet-stream",
      "User-Agent": "music-map-audio-stream/1.0",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });

  if (res.status < 300 || res.status >= 400) {
    return null;
  }
  const loc = res.headers.get("location") || "";
  if (!loc) {
    return null;
  }

  let expiresAtMs = Date.now() + SIGNED_URL_DEFAULT_TTL_MS;
  try {
    const seParam = new URL(loc).searchParams.get("se");
    const parsedMs = Date.parse(seParam || "");
    if (Number.isFinite(parsedMs) && parsedMs > Date.now()) {
      expiresAtMs = parsedMs;
    }
  } catch (_) {
    // Keep default expiry when URL lacks parseable `se`
  }

  signedAssetUrlCache.set(key, { url: loc, expiresAtMs });
  return loc;
}

async function handleRepoAudioRangeStream(repo, assetMap, routeRe, request, url, origin, env, isOriginAllowed) {
  if (!isAudioOriginAllowed(origin, env, isOriginAllowed)) {
    return new Response(null, { status: 403 });
  }
  const cors = buildAudioCorsHeaders(origin);
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: cors });
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405, headers: cors });
  }
  const m = routeRe.exec(url.pathname);
  if (!m) {
    return new Response("Not Found", { status: 404, headers: cors });
  }
  const tag = m[1];
  const rawAsset = m[2];
  let decodedAsset = rawAsset;
  try {
    decodedAsset = decodeURIComponent(rawAsset);
  } catch (_) {
    return new Response("Bad Request", { status: 400, headers: cors });
  }
  if (
    tag.includes("..") ||
    decodedAsset.includes("..") ||
    decodedAsset.includes("/") ||
    decodedAsset.includes("\\")
  ) {
    return new Response("Bad Request", { status: 400, headers: cors });
  }

  const upHeaders = { "User-Agent": "music-map-audio-stream/1.0" };
  const rangeHdr = request.headers.get("range");
  const ifRangeHdr = request.headers.get("if-range");
  if (rangeHdr) upHeaders.Range = rangeHdr;
  if (ifRangeHdr) upHeaders["If-Range"] = ifRangeHdr;

  const token = String((env && (env.GITHUB_AUDIO_TOKEN || env.GITHUB_RELEASE_READ_TOKEN)) || "").trim();
  let upstream = null;

  if (token) {
    let signedUrl = await resolveSignedAssetUrl(repo, assetMap, tag, decodedAsset, token, false);
    if (signedUrl) {
      upstream = await fetch(signedUrl, {
        method: request.method,
        headers: upHeaders,
        redirect: "follow",
      });
      if (upstream.status === 401 || upstream.status === 403) {
        signedUrl = await resolveSignedAssetUrl(repo, assetMap, tag, decodedAsset, token, true);
        if (signedUrl) {
          upstream = await fetch(signedUrl, {
            method: request.method,
            headers: upHeaders,
            redirect: "follow",
          });
        }
      }
    }
  }

  if (!upstream) {
    const ghUrl = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(decodedAsset)}`;
    upstream = await fetch(ghUrl, {
      method: request.method,
      headers: upHeaders,
      redirect: "follow",
      cf: { cacheTtl: 86400, cacheEverything: true },
    });
  }

  if (!upstream.ok && upstream.status !== 206 && upstream.status !== 304 && upstream.status !== 416) {
    return new Response("Upstream Audio Unavailable", { status: upstream.status || 502, headers: cors });
  }

  const outHeaders = new Headers(cors);
  outHeaders.set("Content-Type", audioMimeFromAsset(decodedAsset));
  outHeaders.set("Accept-Ranges", upstream.headers.get("accept-ranges") || "bytes");
  outHeaders.set("Cache-Control", "public, max-age=31536000, immutable");
  for (const h of ["content-length", "content-range", "etag", "last-modified"]) {
    const v = upstream.headers.get(h);
    if (v) outHeaders.set(h, v);
  }

  if (url.searchParams.get("download") === "1") {
    const rawFn =
      (url.searchParams.get("filename") || decodedAsset).replace(/[\r\n"\\/]+/g, "").trim() ||
      decodedAsset;
    const asciiFn = rawFn.replace(/[^\x20-\x7E]+/g, "_") || decodedAsset;
    outHeaders.set(
      "Content-Disposition",
      `attachment; filename="${asciiFn}"; filename*=UTF-8''${encodeURIComponent(rawFn)}`
    );
  }

  return new Response(request.method === "HEAD" ? null : upstream.body, {
    status: upstream.status,
    headers: outHeaders,
  });
}

export async function handleAudioRangeStream(request, url, origin, env, isOriginAllowed) {
  return handleRepoAudioRangeStream(GITHUB_REPO, RELEASE_ASSET_IDS, AUDIO_ROUTE_RE, request, url, origin, env, isOriginAllowed);
}

export async function handleAwakeAudioRangeStream(request, url, origin, env, isOriginAllowed) {
  return handleRepoAudioRangeStream(
    AWAKE_GITHUB_REPO,
    AWAKE_RELEASE_ASSET_IDS,
    AWAKE_AUDIO_ROUTE_RE,
    request,
    url,
    origin,
    env,
    isOriginAllowed
  );
}
