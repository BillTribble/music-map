// ----------------------------------------------------------------------------
// Sangha Desktop / LAN iPad On-Demand Bug Report Endpoint (/api/sangha-bug)
// ----------------------------------------------------------------------------
// Zero background jobs or polling: wakes strictly on POST /api/sangha-bug,
// rate-limits by salted IP hash in D1, optionally uploads a screenshot to the
// `bug-attachments` branch of BillTribble/Samsara-Looper, and opens a GitHub
// Issue directly so musicians never need a GitHub account or email client.

const SANGHA_BUG_MAX_BODY_BYTES = 3_500_000; // ~3.5 MB JSON (covers <=2 MB base64 image + text)
const SANGHA_BUG_MAX_IMAGE_BYTES = 2_000_000; // 2 MB decoded screenshot cap
const SANGHA_BUG_HOURLY_IP_CAP = 6;
const DEFAULT_BUG_REPO = "BillTribble/Samsara-Looper";
const ATTACHMENTS_BRANCH = "bug-attachments";

export const SANGHA_BUG_CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

function bugJson(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...SANGHA_BUG_CORS_HEADERS,
    },
  });
}

function cleanSingleLine(val, maxLen) {
  return String(val || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function cleanMultiline(val, maxLen) {
  return String(val || "")
    .replace(/\r\n/g, "\n")
    .trim()
    .slice(0, maxLen);
}

async function sha256Hex(input) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(input)));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function randomHex(byteLen = 6) {
  const buf = new Uint8Array(byteLen);
  crypto.getRandomValues(buf);
  return Array.from(buf)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function parseDataUrlImage(dataUrl) {
  if (!dataUrl || typeof dataUrl !== "string") return null;
  const m = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl.trim());
  if (!m) return { error: "Unsupported screenshot format (use PNG, JPEG, or WebP)." };
  const rawExt = m[1].toLowerCase();
  const ext = rawExt === "jpeg" ? "jpg" : rawExt;
  const base64 = m[2].replace(/\s+/g, "");
  const approxBytes = Math.floor((base64.length * 3) / 4);
  if (approxBytes > SANGHA_BUG_MAX_IMAGE_BYTES) {
    return { error: "Screenshot is too large (max 2 MB)." };
  }
  return { ext, base64, approxBytes };
}

async function ensureBugRateLimitSchema(db) {
  if (!db) return;
  await db.batch([
    db.prepare(`
      CREATE TABLE IF NOT EXISTS sangha_bug_rate_limits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ip_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      )
    `),
    db.prepare(
      `CREATE INDEX IF NOT EXISTS idx_sangha_bug_rl_ip_time ON sangha_bug_rate_limits(ip_hash, created_at DESC)`
    ),
  ]);
}

async function checkAndRecordBugRateLimit(request, env, nowDate) {
  if (!env.DB) return { allowed: true };
  await ensureBugRateLimitSchema(env.DB);
  const ip =
    request.headers.get("cf-connecting-ip") ||
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown";
  const salt = String(env.IP_HASH_SALT || "sangha-bug-default-salt");
  const ipHash = await sha256Hex(`sangha-bug:${salt}:${ip}`);
  const oneHourAgoIso = new Date(nowDate.getTime() - 3600_000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const nowIso = nowDate.toISOString().replace(/\.\d{3}Z$/, "Z");

  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM sangha_bug_rate_limits WHERE ip_hash = ? AND created_at >= ?`
  )
    .bind(ipHash, oneHourAgoIso)
    .first();

  if (Number(row?.cnt || 0) >= SANGHA_BUG_HOURLY_IP_CAP) {
    return { allowed: false };
  }

  await env.DB.prepare(`INSERT INTO sangha_bug_rate_limits (ip_hash, created_at) VALUES (?, ?)`)
    .bind(ipHash, nowIso)
    .run();
  return { allowed: true };
}

async function ghFetch(apiBase, path, token, init = {}) {
  return fetch(`${apiBase}${path}`, {
    ...init,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "User-Agent": "sangha-bug-reporter-worker/1.0",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(init.headers || {}),
    },
  });
}

async function ensureAttachmentsBranch(apiBase, repo, token) {
  const refCheck = await ghFetch(apiBase, `/repos/${repo}/git/ref/heads/${ATTACHMENTS_BRANCH}`, token);
  if (refCheck.ok) return true;
  if (refCheck.status !== 404) return false;

  // Determine default branch and fork a lightweight branch from its head
  const repoResp = await ghFetch(apiBase, `/repos/${repo}`, token);
  if (!repoResp.ok) return false;
  const repoData = await repoResp.json();
  const defaultBranch = repoData.default_branch || "main";

  const headResp = await ghFetch(apiBase, `/repos/${repo}/git/ref/heads/${defaultBranch}`, token);
  if (!headResp.ok) return false;
  const headData = await headResp.json();
  const sha = headData?.object?.sha;
  if (!sha) return false;

  const createResp = await ghFetch(apiBase, `/repos/${repo}/git/refs`, token, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ref: `refs/heads/${ATTACHMENTS_BRANCH}`,
      sha,
    }),
  });
  return createResp.ok || createResp.status === 422; // 422 = race already created
}

async function uploadScreenshotToGithub(apiBase, repo, token, parsedImage, nowDate) {
  const branchOk = await ensureAttachmentsBranch(apiBase, repo, token);
  if (!branchOk) {
    return { ok: false, reason: "attachments_branch_unavailable" };
  }
  const yyyyMm = nowDate.toISOString().slice(0, 7);
  const stamp = nowDate.toISOString().replace(/[:.]/g, "-");
  const filePath = `bug-attachments/${yyyyMm}/${stamp}-${randomHex(4)}.${parsedImage.ext}`;

  const putResp = await ghFetch(apiBase, `/repos/${repo}/contents/${filePath}`, token, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      message: `Add bug report screenshot (${stamp})`,
      content: parsedImage.base64,
      branch: ATTACHMENTS_BRANCH,
    }),
  });

  if (!putResp.ok) {
    return { ok: false, reason: `upload_http_${putResp.status}` };
  }
  const rawUrl = `https://raw.githubusercontent.com/${repo}/${ATTACHMENTS_BRANCH}/${filePath}`;
  return { ok: true, url: rawUrl };
}

function buildIssueMarkdown(payload, screenshotResult, nowIso) {
  const lines = [];

  if (payload.isOutdated) {
    lines.push(
      `> **Outdated version report:** Filed from \`v${payload.appVersion}\` while \`v${payload.latestVersion}\` was available (user acknowledged running an older version).`,
      ""
    );
  }

  lines.push("## Description", "", payload.description, "");

  if (screenshotResult?.ok && screenshotResult.url) {
    lines.push("## Screenshot", "", `![Bug Screenshot](${screenshotResult.url})`, "");
  } else if (payload.hadScreenshot && screenshotResult && !screenshotResult.ok) {
    lines.push(`_Note: User attached a screenshot, but upload failed (${screenshotResult.reason})._`, "");
  }

  if (payload.reporterContact) {
    lines.push(`**Contact:** ${payload.reporterContact}`, "");
  }

  lines.push(
    "<details>",
    "<summary>Environment</summary>",
    "",
    "| Field | Value |",
    "| :--- | :--- |",
    `| App Version | \`v${payload.appVersion}\` |`,
    `| Build Label | \`${payload.buildLabel || "unknown"}\` |`,
    `| Latest Available | ${payload.latestVersion ? `\`v${payload.latestVersion}\`` : "_unknown_"} |`,
    `| Mode | ${payload.mode || "unknown"} |`,
    `| Client | ${payload.clientType || "unknown"} |`,
    `| Screen | ${payload.screen || "unknown"} |`,
    `| Viewport | ${payload.viewport || "unknown"} |`,
    `| User-Agent | \`${payload.userAgent || "unknown"}\` |`,
    `| Submitted (UTC) | ${nowIso} |`,
    "",
    "</details>"
  );

  return lines.join("\n");
}

export async function handleSanghaBugRequest(request, env) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: SANGHA_BUG_CORS_HEADERS });
  }
  if (request.method !== "POST") {
    return bugJson({ ok: false, error: "Method not allowed" }, 405);
  }

  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > SANGHA_BUG_MAX_BODY_BYTES) {
    return bugJson({ ok: false, error: "Bug report payload is too large (max ~3.5 MB)." }, 413);
  }

  let body;
  try {
    const rawText = await request.text();
    if (rawText.length > SANGHA_BUG_MAX_BODY_BYTES) {
      return bugJson({ ok: false, error: "Bug report payload is too large (max ~3.5 MB)." }, 413);
    }
    body = JSON.parse(rawText);
  } catch {
    return bugJson({ ok: false, error: "Invalid JSON body." }, 400);
  }

  // Honeypot field for bots
  if (body && (body.website || body.company)) {
    return bugJson({ ok: true, issueNumber: 0, issueUrl: "", screenshotAttached: false }, 200);
  }

  const title = cleanSingleLine(body?.title, 140);
  const description = cleanMultiline(body?.description, 6000);
  if (title.length < 3) {
    return bugJson({ ok: false, error: "Please enter a short summary (at least 3 characters)." }, 400);
  }
  if (description.length < 5) {
    return bugJson({ ok: false, error: "Please describe what happened (at least 5 characters)." }, 400);
  }

  const isOutdated = Boolean(body?.isOutdated);
  const acknowledgedOutdated = Boolean(body?.acknowledgedOutdated);
  if (isOutdated && !acknowledgedOutdated) {
    return bugJson(
      { ok: false, error: "Please acknowledge that you are running an older version before submitting." },
      400
    );
  }

  let parsedImage = null;
  if (body?.screenshotDataUrl) {
    parsedImage = parseDataUrlImage(body.screenshotDataUrl);
    if (parsedImage?.error) {
      return bugJson({ ok: false, error: parsedImage.error }, 400);
    }
  }

  const nowDate = new Date();
  const nowIso = nowDate.toISOString().replace(/\.\d{3}Z$/, "Z");

  const rateLimit = await checkAndRecordBugRateLimit(request, env, nowDate);
  if (!rateLimit.allowed) {
    return bugJson(
      { ok: false, error: "Too many bug reports from this network recently. Please try again in an hour." },
      429
    );
  }

  const token = String(env.SANGHA_BUG_GITHUB_TOKEN || env.GITHUB_DISPATCH_TOKEN || "").trim();
  if (!token) {
    return bugJson(
      { ok: false, error: "Bug reporting is not configured on the server yet (missing GitHub token)." },
      503
    );
  }

  const repo = String(env.SANGHA_BUG_REPO || DEFAULT_BUG_REPO).trim();
  const apiBase = String(env.GITHUB_API_BASE_URL || "https://api.github.com").replace(/\/+$/, "");

  const payload = {
    title,
    description,
    appVersion: cleanSingleLine(body?.appVersion || "unknown", 32),
    buildLabel: cleanSingleLine(body?.buildLabel || "", 64),
    latestVersion: cleanSingleLine(body?.latestVersion || "", 32),
    isOutdated,
    acknowledgedOutdated,
    mode: cleanSingleLine(body?.mode || "", 32),
    clientType: cleanSingleLine(body?.clientType || "", 32),
    screen: cleanSingleLine(body?.screen || "", 32),
    viewport: cleanSingleLine(body?.viewport || "", 32),
    userAgent: cleanSingleLine(body?.userAgent || request.headers.get("user-agent") || "", 240),
    reporterContact: cleanSingleLine(body?.reporterContact || "", 160),
    hadScreenshot: Boolean(parsedImage),
  };

  let screenshotResult = null;
  if (parsedImage) {
    try {
      screenshotResult = await uploadScreenshotToGithub(apiBase, repo, token, parsedImage, nowDate);
    } catch {
      screenshotResult = { ok: false, reason: "upload_exception" };
    }
  }

  const issueTitle = isOutdated
    ? `[Bug] [Outdated v${payload.appVersion}] ${payload.title}`
    : `[Bug] ${payload.title}`;
  const labels = ["bug", "from-app"];
  if (isOutdated) labels.push("outdated-version");

  const issueBody = buildIssueMarkdown(payload, screenshotResult, nowIso);

  let ghResp;
  try {
    ghResp = await ghFetch(apiBase, `/repos/${repo}/issues`, token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: issueTitle,
        body: issueBody,
        labels,
      }),
    });
  } catch {
    return bugJson({ ok: false, error: "Could not reach GitHub to file the bug report. Please try again." }, 502);
  }

  if (!ghResp.ok) {
    const status = ghResp.status;
    return bugJson(
      { ok: false, error: `GitHub rejected the bug report (HTTP ${status}). Please try again later.` },
      502
    );
  }

  const created = await ghResp.json();
  return bugJson(
    {
      ok: true,
      issueNumber: created.number,
      issueUrl: created.html_url,
      screenshotAttached: Boolean(screenshotResult?.ok),
    },
    201
  );
}
