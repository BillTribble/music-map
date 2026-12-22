// ----------------------------------------------------------------------------
// Private Site Contact Form Endpoint (POST /api/contact)
// ----------------------------------------------------------------------------
// Keeps Bill's email address completely off billtribble.com: visitors submit
// through this endpoint, which checks origin, honeypot, fill-time, and a
// salted D1 IP-hash hourly rate limit, saves a backup copy in D1, and forwards
// the message via deliverEmailPayload (private GitHub Actions email alert /
// Resend / SMTP / Cloudflare Email Routing — whatever transport is configured).

const CONTACT_MAX_BODY_BYTES = 32768;
const CONTACT_MIN_FILL_MS = 1500;
const CONTACT_HOURLY_IP_CAP = 5;
const CONTACT_EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

function contactJson(body, status = 200, corsHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders,
    },
  });
}

function cleanLine(val, maxLen) {
  return String(val ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function cleanMessage(val, maxLen) {
  return String(val ?? "")
    .replace(/\r\n/g, "\n")
    .trim()
    .slice(0, maxLen);
}

function escHtml(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function cleanSourcePage(val) {
  const s = cleanLine(val, 250);
  if (!s) return "/contact";
  if (s.startsWith("/") && !s.startsWith("//")) return s;
  return "/contact";
}

function randomId() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return "ct_" + Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function ensureContactSchema(db) {
  if (!db) return;
  await db.batch([
    db.prepare(`
      CREATE TABLE IF NOT EXISTS site_contact_messages (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        name TEXT NOT NULL DEFAULT '',
        email TEXT NOT NULL,
        subject TEXT NOT NULL,
        message TEXT NOT NULL,
        source_page TEXT NOT NULL,
        country TEXT NOT NULL DEFAULT 'Unknown',
        ip_hash TEXT NOT NULL,
        delivery_status TEXT NOT NULL DEFAULT 'pending'
      )
    `),
    db.prepare(`
      CREATE INDEX IF NOT EXISTS idx_site_contact_ip_created
      ON site_contact_messages (ip_hash, created_at)
    `),
  ]);
}

function buildContactMailPayload({ name, email, subject, message, sourcePage, country, createdAt }) {
  const deepLink = `https://billtribble.com${sourcePage}`;
  const mailSubject = `✉ Contact: ${subject}${name ? ` — ${name}` : ""}`.slice(0, 180);
  const headline = name
    ? `${name} sent a message via "${subject}"`
    : `New message via "${subject}"`;
  const replyMailtoHref = `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent(`Re: ${subject}`)}`;

  const text = [
    headline,
    "",
    `From: ${name ? `${name} <${email}>` : email}`,
    `Topic: ${subject}`,
    `Page: ${deepLink}`,
    `Country / Time: ${country} · ${createdAt}`,
    "",
    "Message:",
    message,
  ].join("\n");

  const html = [
    `<p><strong>${escHtml(headline)}</strong></p>`,
    `<p><strong>From:</strong> ${escHtml(name ? `${name} <${email}>` : email)}<br>`,
    `<strong>Topic:</strong> ${escHtml(subject)}<br>`,
    `<strong>Page:</strong> <a href="${escHtml(deepLink)}">${escHtml(deepLink)}</a><br>`,
    `<strong>Country / Time:</strong> ${escHtml(country)} &middot; ${escHtml(createdAt)}</p>`,
    `<blockquote style="border-left:3px solid #ccc;padding-left:12px;margin:16px 0;white-space:pre-wrap;">${escHtml(message)}</blockquote>`,
    `<p><a href="${escHtml(replyMailtoHref)}">Reply to ${escHtml(email)}</a></p>`,
  ].join("\n");

  return {
    dispatchEventType: "site_contact",
    fromName: "Bill Tribble Site",
    subject: mailSubject,
    headline,
    deepLink,
    statsUrl: "https://lab.btribble.com/stats/",
    replyTo: email,
    replyMailtoHref,
    text,
    html,
    meta: {
      event_type: "site_contact",
      sender_name: name,
      sender_email: email,
      contact_subject: subject,
      contact_message: message,
      source_page: sourcePage,
      country,
      created_at: createdAt,
    },
  };
}

export async function flushFailedSiteContactMessages(env, deps) {
  const { deliverEmailPayload, isSuccessfulDelivery } = deps || {};
  if (!env || !env.DB || typeof deliverEmailPayload !== "function") {
    return { checked: 0, sent: 0, failed: 0 };
  }

  await ensureContactSchema(env.DB);
  const dueRes = await env.DB.prepare(
    `SELECT id, created_at, name, email, subject, message, source_page, country, delivery_status
     FROM site_contact_messages
     WHERE delivery_status NOT LIKE '%:sent:%'
       AND delivery_status NOT LIKE '%:partial:%'
       AND delivery_status NOT LIKE '%:captured:%'
     ORDER BY created_at ASC
     LIMIT 10`
  ).all();

  const rows = (dueRes && dueRes.results) || [];
  let sent = 0;
  let failed = 0;

  for (const row of rows) {
    if (!row || !row.id || !row.email) continue;
    const mail = buildContactMailPayload({
      name: cleanLine(row.name, 120),
      email: cleanLine(row.email, 254).toLowerCase(),
      subject: cleanLine(row.subject, 160) || "Contact from billtribble.com",
      message: cleanMessage(row.message, 4000),
      sourcePage: cleanSourcePage(row.source_page),
      country: cleanLine(row.country, 40) || "Unknown",
      createdAt: String(row.created_at || ""),
    });

    let deliveryStatus = "no_transport";
    try {
      deliveryStatus = await deliverEmailPayload(mail, env);
    } catch (err) {
      deliveryStatus = `err:${String(err && err.message ? err.message : err).slice(0, 80)}`;
    }

    try {
      await env.DB.prepare(`UPDATE site_contact_messages SET delivery_status = ? WHERE id = ?`)
        .bind(String(deliveryStatus).slice(0, 200), row.id)
        .run();
    } catch {
      // Non-fatal
    }

    const ok =
      typeof isSuccessfulDelivery === "function"
        ? isSuccessfulDelivery(deliveryStatus)
        : /:(sent|partial|captured):/.test(String(deliveryStatus));
    if (ok) sent++;
    else failed++;
  }

  return { checked: rows.length, sent, failed };
}

export async function handleDeliveryHealthCheck(url, env, corsHeaders) {
  let failedContacts = 0;
  let lastContactError = null;
  let stuckWaitlist = 0;

  if (env && env.DB) {
    try {
      await ensureContactSchema(env.DB);
      const contactCntRow = await env.DB.prepare(
        `SELECT COUNT(*) AS cnt
         FROM site_contact_messages
         WHERE delivery_status NOT LIKE '%:sent:%'
           AND delivery_status NOT LIKE '%:partial:%'
           AND delivery_status NOT LIKE '%:captured:%'`
      ).first();
      failedContacts = Number((contactCntRow && contactCntRow.cnt) || 0);

      if (failedContacts > 0) {
        const lastErrRow = await env.DB.prepare(
          `SELECT delivery_status
           FROM site_contact_messages
           WHERE delivery_status NOT LIKE '%:sent:%'
             AND delivery_status NOT LIKE '%:partial:%'
             AND delivery_status NOT LIKE '%:captured:%'
           ORDER BY created_at DESC
           LIMIT 1`
        ).first();
        lastContactError = lastErrRow && lastErrRow.delivery_status
          ? String(lastErrRow.delivery_status).slice(0, 120)
          : null;
      }
    } catch {
      // Leave defaults if schema probe fails
    }

    for (const tbl of ["sangha_waitlist", "groove_explorer_waitlist"]) {
      try {
        const wlRow = await env.DB.prepare(
          `SELECT COUNT(*) AS cnt
           FROM ${tbl}
           WHERE notified_at IS NULL
             AND created_at <= strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-15 minutes')`
        ).first();
        stuckWaitlist += Number((wlRow && wlRow.cnt) || 0);
      } catch {
        // Table may not exist in minimal envs
      }
    }
  }

  const emailBindingOk = Boolean(env && env.EMAIL && typeof env.EMAIL.send === "function");
  const notifyToConfigured = Boolean(
    env && env.NOTIFY_TO_EMAIL && String(env.NOTIFY_TO_EMAIL).includes("@")
  );
  const ok = emailBindingOk && notifyToConfigured && failedContacts === 0 && stuckWaitlist === 0;

  return contactJson(
    {
      ok,
      service: "music-map-events",
      transport: "cloudflare_email",
      email_binding_ok: emailBindingOk,
      notify_to_configured: notifyToConfigured,
      failed_contacts: failedContacts,
      stuck_waitlist: stuckWaitlist,
      last_contact_error: lastContactError,
    },
    200,
    corsHeaders
  );
}

export async function handleSiteContactRequest(request, env, corsHeaders, deps) {
  const { deliverEmailPayload, isOriginAllowed, isSuccessfulDelivery, sha256Hex } = deps || {};
  const origin = request.headers.get("origin") || "";

  if (origin && typeof isOriginAllowed === "function" && !isOriginAllowed(origin, env)) {
    return contactJson({ ok: false, error: "Forbidden origin" }, 403, corsHeaders);
  }

  const contentLength = Number(request.headers.get("content-length") || "0");
  if (contentLength > CONTACT_MAX_BODY_BYTES) {
    return contactJson({ ok: false, error: "Message payload is too large." }, 413, corsHeaders);
  }

  let rawBody;
  try {
    rawBody = await request.text();
  } catch {
    return contactJson({ ok: false, error: "Could not read request body." }, 400, corsHeaders);
  }

  if (rawBody.length > CONTACT_MAX_BODY_BYTES) {
    return contactJson({ ok: false, error: "Message payload is too large." }, 413, corsHeaders);
  }

  let payload;
  try {
    payload = JSON.parse(rawBody || "{}");
  } catch {
    return contactJson({ ok: false, error: "Invalid request format." }, 400, corsHeaders);
  }

  // Silent anti-spam: honeypot field must stay empty
  if (String(payload.website ?? "").trim() !== "") {
    return contactJson({ ok: true, id: "accepted" }, 200, corsHeaders);
  }

  // Silent anti-spam: minimum fill time (1.5s)
  if (payload.started_at_ms !== undefined && payload.started_at_ms !== null && payload.started_at_ms !== "") {
    const startedMs = Number(payload.started_at_ms);
    if (Number.isFinite(startedMs) && startedMs > 0 && Date.now() - startedMs < CONTACT_MIN_FILL_MS) {
      return contactJson({ ok: true, id: "accepted" }, 200, corsHeaders);
    }
  }

  const name = cleanLine(payload.name, 120);
  const email = cleanLine(payload.email, 254).toLowerCase();
  const subject = cleanLine(payload.subject, 160) || "Contact from billtribble.com";
  const message = cleanMessage(payload.message, 4000);
  const sourcePage = cleanSourcePage(payload.source_page);

  if (!email || !CONTACT_EMAIL_RE.test(email)) {
    return contactJson({ ok: false, error: "Please enter a valid email address so I can reply." }, 400, corsHeaders);
  }
  if (message.length < 3) {
    return contactJson({ ok: false, error: "Please write a short message before sending." }, 400, corsHeaders);
  }

  const country = cleanLine(
    (request.cf && request.cf.country) || request.headers.get("cf-ipcountry") || "Unknown",
    40
  ) || "Unknown";
  const rawIp = request.headers.get("cf-connecting-ip") || "unknown";
  const salt = String((env && env.IP_HASH_SALT) || "site-contact-default-salt");
  const ipHash = typeof sha256Hex === "function" ? await sha256Hex(`${salt}:contact:${rawIp}`, 24) : "anon";

  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const hourAgoIso = new Date(Date.now() - 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const rowId = randomId();

  if (env && env.DB) {
    await ensureContactSchema(env.DB);
    const rateRow = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM site_contact_messages WHERE ip_hash = ? AND created_at >= ?`
    )
      .bind(ipHash, hourAgoIso)
      .first();
    if (Number((rateRow && rateRow.cnt) || 0) >= CONTACT_HOURLY_IP_CAP) {
      return contactJson(
        { ok: false, error: "Too many messages sent recently — please try again in a little while." },
        429,
        corsHeaders
      );
    }

    await env.DB.prepare(
      `INSERT INTO site_contact_messages
       (id, created_at, name, email, subject, message, source_page, country, ip_hash, delivery_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`
    )
      .bind(rowId, nowIso, name, email, subject, message, sourcePage, country, ipHash)
      .run();
  }

  const mailPayload = buildContactMailPayload({
    name,
    email,
    subject,
    message,
    sourcePage,
    country,
    createdAt: nowIso,
  });

  let deliveryStatus = "no_transport";
  if (typeof deliverEmailPayload === "function") {
    try {
      deliveryStatus = await deliverEmailPayload(mailPayload, env);
    } catch (err) {
      deliveryStatus = `err:${String(err && err.message ? err.message : err).slice(0, 80)}`;
    }
  }

  if (env && env.DB) {
    try {
      await env.DB.prepare(`UPDATE site_contact_messages SET delivery_status = ? WHERE id = ?`)
        .bind(String(deliveryStatus).slice(0, 200), rowId)
        .run();
    } catch {
      // Non-fatal: message is already stored
    }
  }

  const delivered =
    typeof isSuccessfulDelivery === "function"
      ? isSuccessfulDelivery(deliveryStatus)
      : /sent:|captured:/.test(String(deliveryStatus));

  return contactJson({ ok: true, id: rowId, delivered }, 200, corsHeaders);
}
