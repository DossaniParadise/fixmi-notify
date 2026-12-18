/**
 * ═══════════════════════════════════════════════════════════════════════════
 *  DTiQ 360iQ CAMERA ALERTS  →  FixMi TICKETS
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * DTiQ's 360iQ system emails "Camera Offline | Location <store>" when cameras
 * drop, and sends the SAME subject again when they come back ("has regained
 * connection"). DTiQ sends a copy to dtiq-alerts@reply.dossaniparadise.com,
 * Postmark receives it and POSTs it to /api/inbound, and /api/inbound hands it
 * to this file instead of treating it as a reply to a ticket.
 *
 * What it does with each alert:
 *
 *   Cameras LOST connection
 *     · The store already has an open IT → Camera ticket?  Add a comment
 *       listing the cameras and keep track of which ones are down.
 *     · No open camera ticket?  Open a new one (IT → Camera, Unassigned),
 *       numbered exactly like a ticket typed into FixMi (e.g. 25290-IT-0007).
 *
 *   Cameras REGAINED connection
 *     · Comment on the open ticket.
 *     · If this file opened the ticket, nobody has picked it up yet, and every
 *       camera on it is back, move it to Waiting ("all cameras back online —
 *       confirm and close"). A person still closes it. Nothing closes itself.
 *     · No open ticket?  Nothing to do; logged only.
 *
 *   Location not recognised (no matching FixMi store)
 *     · Nothing is written. One email goes to DTIQ_ALERTS_FALLBACK_TO so the
 *       alert is never lost silently. Fix it by adding a line to
 *       lib/dtiq-alerts-locations.js.
 *
 * ── SWITCHES (Vercel → Settings → Environment Variables) ───────────────────
 *   DTIQ_ALERTS_ENABLED       "1" = write tickets.  Anything else = PREVIEW:
 *                             read, match and log what WOULD happen, write
 *                             nothing, email nobody. Starts in preview.
 *   DTIQ_ALERTS_ADDRESS       optional  default dtiq-alerts@reply.dossaniparadise.com
 *   DTIQ_ALERTS_SENDERS       optional  comma list, default 360iqsystem@dtiq.com
 *   DTIQ_ALERTS_FORWARDERS    optional  our own mailboxes allowed to FORWARD a
 *                             360iQ alert to the alerts address, to file one that
 *                             only reached an inbox. Default itsupport@dossaniparadise.com
 *   DTIQ_ALERTS_FALLBACK_TO   optional  default itsupport@dossaniparadise.com
 *   DTIQ_ALERTS_ON_RECOVERY   optional  "waiting" (default) or "comment"
 *
 *   Uses the variables fixmi-notify already has: FIXMI_WRITE_PASSWORD,
 *   FIXMI_MASTER_URL, POSTMARK_TOKEN, FIXMI_FROM, FIXMI_STREAM.
 *
 * Every log line from this file starts with [dtiq-alerts] so it can be
 * filtered in Vercel → Logs.
 * ═══════════════════════════════════════════════════════════════════════════
 */

const crypto = require("crypto");
const LOCATION_OVERRIDES = require("./dtiq-alerts-locations.js");

const TAG = "[dtiq-alerts]";
const TICKETS_NODE = "maintenanceTickets";
const SEQ_NODE = "admins/ticketSeq";
const OPEN_STATUSES = ["unassigned", "assigned", "dispatched", "waiting", "in_progress", "finished"];

/* Who the ticket says it came from. Shown in FixMi as "Opened by". */
const ALERT_AUTHOR = {
  name: "360iQ Alerts (automatic)",
  role: "system",
};

const cfg = () => ({
  enabled: process.env.DTIQ_ALERTS_ENABLED === "1",
  address: lc(process.env.DTIQ_ALERTS_ADDRESS || "dtiq-alerts@reply.dossaniparadise.com"),
  senders: String(process.env.DTIQ_ALERTS_SENDERS || "360iqsystem@dtiq.com").split(",").map(lc).filter(Boolean),
  forwarders: String(process.env.DTIQ_ALERTS_FORWARDERS || "itsupport@dossaniparadise.com").split(",").map(lc).filter(Boolean),
  fallbackTo: process.env.DTIQ_ALERTS_FALLBACK_TO || "itsupport@dossaniparadise.com",
  onRecovery: lc(process.env.DTIQ_ALERTS_ON_RECOVERY || "waiting") === "comment" ? "comment" : "waiting",
  masterUrl: process.env.FIXMI_MASTER_URL || "https://alignment-api-khaki.vercel.app/api/dpm-alignment",
  writePass: process.env.FIXMI_WRITE_PASSWORD || "",
  postmarkToken: process.env.POSTMARK_TOKEN || "",
  from: process.env.FIXMI_FROM || "randm@dossaniparadise.com",
  stream: process.env.FIXMI_STREAM || "outbound",
});

function lc(v) { return String(v || "").trim().toLowerCase(); }
function arr(v) { return Array.isArray(v) ? v : (v && typeof v === "object" ? Object.values(v) : (v ? [v] : [])); }
function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
function shareToken() { return crypto.randomBytes(15).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
function pad4(n) { return String(n).padStart(4, "0"); }

/* ─────────────────────────────────────────────────────────────────────────
   1. IS THIS A 360iQ ALERT?
   Sent from DTiQ's 360iQ address, to our alerts address, and the mail itself
   proves it really came from dtiq.com (DKIM signature valid for the From
   domain, or SPF pass for DTiQ's sending service). The webhook's own ?key=
   or Basic Auth check in /api/inbound runs before any of this.
   ───────────────────────────────────────────────────────────────────────── */
function headerMap(payload) {
  const h = {};
  arr(payload.Headers).forEach(x => { if (x && x.Name) h[lc(x.Name)] = String(x.Value || ""); });
  return h;
}

/* A 360iQ alert FORWARDED from one of our own mailboxes (e.g. ITSupport
   forwarding alerts that arrived before dtiq-alerts@ existed). The forward
   must come from an address in DTIQ_ALERTS_FORWARDERS and still carry the
   original 360iQ text. */
function isForwardedAlert(payload, c = cfg()) {
  const from = lc((payload.FromFull && payload.FromFull.Email) || payload.From);
  if (!c.forwarders.includes(from)) return false;
  const body = `${payload.TextBody || ""} ${payload.HtmlBody || ""}`;
  return /Camera Offline \| Location/i.test(`${payload.Subject || ""} ${body}`) && /360iQSystem@dtiq\.com/i.test(body);
}

function sentToAlerts(payload, c) {
  const to = [payload.OriginalRecipient, payload.To, ...arr(payload.ToFull).map(t => t && t.Email)].map(lc).join(" ");
  return to.includes(c.address);
}

function isDtiqAlert(payload, c = cfg()) {
  if (!sentToAlerts(payload, c)) return false;
  const from = lc((payload.FromFull && payload.FromFull.Email) || payload.From);
  return c.senders.includes(from) || isForwardedAlert(payload, c);
}

/* Proves the mail really came from the domain it claims: DTiQ's own alerts
   are signed by dtiq.com; forwards are signed by dossaniparadise.com. */
function isAuthentic(payload) {
  const h = headerMap(payload);
  const tests = h["x-spam-tests"] || "";
  const spf = h["received-spf"] || "";
  if (/\bDKIM_VALID_AU\b/.test(tests)) return true;                         // signed by the From domain itself
  if (/^\s*pass\b/i.test(spf) && /(dtiq\.com|dossaniparadise\.com)/i.test(spf)) return true;
  return false;
}

/* ─────────────────────────────────────────────────────────────────────────
   2. WHAT DOES THE ALERT SAY?
   360iQ sends HTML only (TextBody is empty), with a tracking pixel at the end.
   Returns { kind: "offline" | "online" | "unknown", location, cameras[] }.
   ───────────────────────────────────────────────────────────────────────── */
function htmlToText(html) {
  return String(html || "")
    .replace(/<img[^>]*>/gi, "")
    .replace(/<\/(p|li|div|br|tr|h\d)>/gi, "\n").replace(/<br\s*\/?>/gi, "\n").replace(/<li[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
}

function parseAlert(payload) {
  const text = (String(payload.TextBody || "").trim() || htmlToText(payload.HtmlBody)).replace(/\s+\n/g, "\n");
  const flat = text.replace(/\s+/g, " ");
  const subject = String(payload.Subject || "");

  const subjLoc = (subject.match(/\|\s*Location\s+(.+)$/i) || [])[1];
  const bodyLoc = (flat.match(/\bat location\s+(.+?)\s+(?:lost|has regained|regained)\s+connection/i) || [])[1];
  const location = String(bodyLoc || subjLoc || "").trim();

  let kind = "unknown";
  if (/\bregained connection\b/i.test(flat)) kind = "online";
  else if (/\blost connection\b/i.test(flat)) kind = "offline";

  const cameras = [];
  const re = /Camera name:\s*([^\n]+)/gi;
  let m;
  while ((m = re.exec(text))) {
    const name = m[1].trim();
    if (name && !cameras.includes(name)) cameras.push(name);
  }
  return { kind, location, cameras, subject, text };
}

/* ─────────────────────────────────────────────────────────────────────────
   3. WHICH FixMi STORE IS IT?
   In order:
     a. lib/dtiq-alerts-locations.js — exact 360iQ name → FixMi store number.
     b. The number in the 360iQ name ("BK - 25290 (Jacksonville)" → 25290,
        "Paradise Quick Stop 13" → 13) against each store's storeNumber,
        compared as numbers so "02390" and "2390" match. If two stores share
        that number, the brand words decide (Burger King / Quick Stop /
        Subway / Car Wash).
     c. The name in brackets or the whole name against the store name.
   Anything still unclear is NOT guessed: it goes to the fallback email.
   ───────────────────────────────────────────────────────────────────────── */
function brandOf(name) {
  const n = lc(name);
  if (/burger\s*king|\bbk\b/.test(n)) return "bk";
  if (/subway/.test(n)) return "subway";
  if (/car\s*wash|\bwash\b/.test(n)) return "carwash";
  if (/quick\s*stop|\bqs\b|c-?store|\bstop\b/.test(n)) return "cstore";
  return "";
}
function storeBrand(st) { return lc(st && st.division) || brandOf(st && (st.storeName || st.name)); }
function words(s) { return lc(s).replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter(w => w.length > 2); }

function matchStore(master, location) {
  const stores = master.restaurants || {};
  const entries = Object.entries(stores).filter(([, st]) => st);
  const want = String(location || "").trim();
  if (!want) return { storeId: null, how: "the alert had no location name" };

  const override = LOCATION_OVERRIDES[want] || LOCATION_OVERRIDES[lc(want)];
  if (override) {
    const hit = entries.find(([id, st]) => id === override || lc(st.storeNumber) === lc(override)
      || Number(String(st.storeNumber || "").replace(/\D/g, "")) === Number(String(override).replace(/\D/g, "")));
    if (hit) return { storeId: hit[0], how: "lib/dtiq-alerts-locations.js" };
  }

  const num = (want.match(/(\d{1,6})(?!.*\d)/) || [])[1];       // the last number in the name
  if (num) {
    const n = Number(num);
    let hits = entries.filter(([, st]) => {
      const d = String(st.storeNumber || "").replace(/\D/g, "");
      return d && Number(d) === n;
    });
    if (hits.length > 1) {
      const b = brandOf(want);
      const narrowed = hits.filter(([, st]) => storeBrand(st) === b);
      if (narrowed.length) hits = narrowed;
    }
    if (hits.length === 1) return { storeId: hits[0][0], how: `store number ${num}` };
    if (hits.length > 1) return { storeId: null, how: `store number ${num} matches ${hits.length} stores` };
  }

  const inBrackets = (want.match(/\(([^)]+)\)/) || [])[1];
  const target = words(inBrackets || want);
  if (target.length) {
    const b = brandOf(want);
    const hits = entries.filter(([, st]) => {
      const have = words(st.storeName || st.name);
      return target.every(w => have.includes(w)) && (!b || storeBrand(st) === b);
    });
    if (hits.length === 1) return { storeId: hits[0][0], how: "store name" };
  }
  return { storeId: null, how: "no store matched" };
}

/* ─────────────────────────────────────────────────────────────────────────
   4. CATEGORY: IT → Camera, as the store's own category list spells it.
   Burger Kings have an IT → Camera subcategory; divisions with a flat list
   just get IT.
   ───────────────────────────────────────────────────────────────────────── */
function divisionOf(st) {
  const d = lc(st && st.division);
  if (["bk", "cstore", "carwash", "subway", "other"].includes(d)) return d;
  return brandOf(st && st.storeName) || "other";
}
function cameraCategory(master, st) {
  const stored = ((master.admins || {}).divisionCategories || {})[divisionOf(st)];
  const it = Array.isArray(stored) ? stored.find(c => c && c.key === "it") : null;
  const subs = it ? arr(it.subs) : (divisionOf(st) === "bk" ? [{ key: "it_camera", label: "Camera" }] : []);
  const cam = subs.find(s => s && (s.key === "it_camera" || /camera/i.test(s.label || "")));
  return {
    category: "it",
    subcategory: cam ? cam.key : "",
    categoryLabel: cam ? `IT → ${cam.label || "Camera"}` : "IT",
  };
}

/* ─────────────────────────────────────────────────────────────────────────
   5. FIND THE OPEN TICKET TO ADD TO
   Prefer a ticket this file opened; otherwise any open IT camera ticket at
   the store (one somebody typed in by hand counts too, so there is never a
   duplicate next to a person's own ticket).
   ───────────────────────────────────────────────────────────────────────── */
function isCameraTicket(t) {
  return t && (t.source === "360iq-alert" || t.subcategory === "it_camera"
    || (t.category === "it" && /camera/i.test(`${t.categoryLabel || ""} ${t.description || ""}`)));
}
function findOpenTicket(master, storeId) {
  const open = Object.entries(master[TICKETS_NODE] || {})
    .filter(([, t]) => t && t.storeId === storeId && OPEN_STATUSES.includes(t.status) && isCameraTicket(t))
    .sort((a, b) => (b[1].source === "360iq-alert") - (a[1].source === "360iq-alert") || (b[1].createdAt || 0) - (a[1].createdAt || 0));
  return open.length ? { id: open[0][0], ticket: open[0][1] } : null;
}

/* ─────────────────────────────────────────────────────────────────────────
   6. TICKET NUMBER, the same way the FixMi app numbers a ticket:
      <store digits>-IT-<next number>, reserved in admins/ticketSeq first.
   ───────────────────────────────────────────────────────────────────────── */
function seqKey(stem) { return String(stem).toUpperCase().replace(/[.$#[\]/]/g, "_"); }
function nextShortId(master, st) {
  const digits = String((st && st.storeNumber) || "").replace(/\D/g, "") || "00000";
  const stem = `${digits}-IT`;
  const key = seqKey(stem);
  let n = Number((((master.admins || {}).ticketSeq) || {})[key]) || 0;
  Object.values(master[TICKETS_NODE] || {}).forEach(t => {
    [t && t.shortId, ...arr(t && t.previousShortIds)].forEach(s => {
      const m = typeof s === "string" && s.match(/^(.+)-(\d+)$/);
      if (m && seqKey(m[1]) === key) n = Math.max(n, parseInt(m[2], 10));
    });
  });
  n += 1;
  return { shortId: `${stem}-${pad4(n)}`, seqPath: `${SEQ_NODE}/${key}`, n };
}

/* ─────────────────────────────────────────────────────────────────────────
   7. WRITING
   ───────────────────────────────────────────────────────────────────────── */
async function writeMaster(c, updates) {
  const r = await fetch(c.masterUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: c.writePass, updates }),
  });
  if (!r.ok) throw new Error(`write failed (HTTP ${r.status}) ${(await r.text().catch(() => "")).slice(0, 160)}`);
}

function storeLabelOf(st, fallback) {
  return (st && (st.storeName || st.name)) || fallback || "this store";
}

function describeNew(alert, st) {
  return [
    `360iQ reports ${alert.cameras.length === 1 ? "this camera" : `${alert.cameras.length} cameras`} offline at ${storeLabelOf(st, alert.location)}:`,
    ...alert.cameras.map(n => `• ${n}`),
    "",
    "Opened automatically from a DTiQ 360iQ alert. Before sending anyone, have the store check the camera's power and cable, or call DTiQ support at 1-800-933-8388 (option 1).",
    "This ticket will get a comment when 360iQ reports the camera back online.",
  ].join("\n");
}

function priorityFor(alert) {
  return alert.cameras.length >= 3 ? "urgent" : "normal";
}

/* Camera states kept on the ticket, so a later "regained" can tell whether
   everything on this ticket is back. { "<camera>": { state, at } } */
function mergeCameras(prev, alert, at) {
  const out = { ...(prev || {}) };
  alert.cameras.forEach(name => { out[name] = { state: alert.kind === "online" ? "online" : "offline", at }; });
  return out;
}
function allOnline(cams) {
  const v = Object.values(cams || {});
  return v.length > 0 && v.every(x => x && x.state === "online");
}

function alertComment(alert, text) {
  return {
    id: uid(),
    by: ALERT_AUTHOR.name,
    role: ALERT_AUTHOR.role,
    email: cfg().address,
    text,
    ts: Date.now(),
    viaEmail: true,
    source: "360iq-alert",
  };
}

/* ─────────────────────────────────────────────────────────────────────────
   8. THE FALLBACK EMAIL — for an alert that matches no store.
   ───────────────────────────────────────────────────────────────────────── */
async function sendFallback(c, alert, reason) {
  if (!c.postmarkToken) { console.warn(TAG, "fallback email skipped: POSTMARK_TOKEN is not set"); return false; }
  const body = [
    "A DTiQ 360iQ alert came in, but FixMi could not tell which store it is for, so no ticket was opened or updated.",
    "",
    `Location in the alert: ${alert.location || "(none)"}`,
    `Why: ${reason}`,
    `Cameras: ${alert.cameras.join(", ") || "(none listed)"}`,
    `Alert type: ${alert.kind === "online" ? "back online" : alert.kind === "offline" ? "offline" : "not recognised"}`,
    "",
    "To fix: add this location to lib/dtiq-alerts-locations.js in the fixmi-notify repo.",
    "",
    "--- the alert ---",
    alert.text,
  ].join("\n");
  const r = await fetch("https://api.postmarkapp.com/email", {
    method: "POST",
    headers: { "Accept": "application/json", "Content-Type": "application/json", "X-Postmark-Server-Token": c.postmarkToken },
    body: JSON.stringify({
      From: c.from, To: c.fallbackTo, MessageStream: c.stream,
      Subject: `[360iQ alert not filed] ${alert.subject}`,
      TextBody: body, TrackOpens: false, TrackLinks: "None", Tag: "dtiq-alert-unmatched",
    }),
  }).catch(e => ({ ok: false, status: 0, e }));
  if (!r.ok) console.error(TAG, "fallback email failed", r.status);
  return !!r.ok;
}

/* ─────────────────────────────────────────────────────────────────────────
   9. THE HANDLER — called by /api/inbound.
   `notify(payload)` is /api/inbound's callNotify, so emails about these
   tickets go out exactly like every other FixMi ticket email.
   Returns the JSON /api/inbound answers Postmark with (always a 200).
   ───────────────────────────────────────────────────────────────────────── */
async function handleDtiqAlert(payload, { notify } = {}) {
  const c = cfg();
  const mode = c.enabled ? "LIVE" : "PREVIEW";
  const msgId = String(payload.MessageID || "").trim();

  if (!isAuthentic(payload)) {
    console.warn(TAG, "ignored: not signed by dtiq.com", msgId, payload.Subject);
    return { ignored: true, reason: "360iQ alert failed the DKIM/SPF check" };
  }

  const alert = parseAlert(payload);
  /* What makes two copies of one alert "the same": DTiQ's own email has a
     Message ID; a forward gets a new one, so it is keyed on what it says and
     when 360iQ originally sent it (the "Sent:" line Outlook adds). */
  const sentLine = (alert.text.match(/^\s*\**Sent:\**\s*([^\n]+)/im) || [])[1] || "";
  const alertKey = isForwardedAlert(payload, c)
    ? `fwd|${alert.kind}|${lc(alert.location)}|${alert.cameras.map(lc).join(",")}|${sentLine.trim()}`
    : msgId;
  if (!alert.cameras.length && alert.kind !== "unknown") {
    console.warn(TAG, "ignored: no camera names in the alert", payload.Subject);
    return { ignored: true, reason: "no camera names in the alert" };
  }

  const r = await fetch(c.masterUrl, { headers: { accept: "application/json" } });
  if (!r.ok) return { ignored: true, reason: `could not read the master (HTTP ${r.status})` };
  const master = await r.json();

  const { storeId, how } = matchStore(master, alert.location);
  if (!storeId) {
    console.warn(TAG, mode, "UNMATCHED location:", JSON.stringify(alert.location), "-", how);
    if (c.enabled) await sendFallback(c, alert, how);
    return { ok: false, mode, unmatched: alert.location, reason: how };
  }
  const st = (master.restaurants || {})[storeId] || {};
  const label = storeLabelOf(st, alert.location);
  const now = Date.now();
  const open = findOpenTicket(master, storeId);

  // Same email delivered twice (Postmark retry): do nothing the second time.
  if (open && alertKey && arr((open.ticket.dtiqAlert || {}).messageIds).includes(alertKey)) {
    return { ignored: true, reason: "already handled", ticket: open.ticket.shortId };
  }

  /* ---- unknown alert type: keep it, never act on it automatically ---- */
  if (alert.kind === "unknown") {
    console.warn(TAG, mode, "alert type not recognised for", label, "-", payload.Subject);
    if (c.enabled) await sendFallback(c, alert, "the alert wording was not 'lost connection' or 'regained connection'");
    return { ok: false, mode, reason: "alert type not recognised", store: label };
  }

  /* ---- cameras back online ---- */
  if (alert.kind === "online") {
    if (!open) {
      console.log(TAG, mode, "back online, no open ticket:", label, alert.cameras.join(", "));
      return { ok: true, mode, action: "none", reason: "back online and no open camera ticket", store: label };
    }
    const t = open.ticket;
    const cams = mergeCameras((t.dtiqAlert || {}).cameras, alert, now);
    const everythingBack = allOnline(cams);
    const canMove = c.onRecovery === "waiting" && everythingBack && t.source === "360iq-alert" && t.status === "unassigned";
    const text = `360iQ: back online — ${alert.cameras.join(", ")}.` +
      (everythingBack ? (canMove ? " Every camera on this ticket is back. Moved to Waiting: confirm and close." : " Every camera on this ticket is back.") : "");
    const comment = alertComment(alert, text);
    const updated = {
      ...t,
      comments: [...arr(t.comments), comment],
      dtiqAlert: { ...(t.dtiqAlert || {}), cameras: cams, lastAlertAt: now, messageIds: [...arr((t.dtiqAlert || {}).messageIds), alertKey].filter(Boolean).slice(-50) },
      updatedAt: now,
      ...(canMove ? {
        status: "waiting",
        waitingReason: "Other",                                 // one of FixMi's own Waiting reasons; the comment says why
        activity: [...arr(t.activity), { ts: now, by: ALERT_AUTHOR.name, role: ALERT_AUTHOR.role, action: "status", fromStatus: t.status, toStatus: "waiting", note: "All cameras back online per 360iQ" }],
      } : {}),
    };
    console.log(TAG, mode, canMove ? "back online → Waiting:" : "back online → comment:", t.shortId, label, alert.cameras.join(", "));
    if (!c.enabled) return { ok: true, mode, action: canMove ? "comment+waiting" : "comment", ticket: t.shortId, store: label, text };
    await writeMaster(c, { [`${TICKETS_NODE}/${open.id}`]: updated });
    if (notify) await notify(canMove
      ? { event: "status", ticketId: open.id, ticket: updated, prevStatus: t.status, actorName: ALERT_AUTHOR.name, actorEmail: c.address, _master: master }
      : { event: "comment", ticketId: open.id, ticket: updated, comment: { by: comment.by, text, ts: comment.ts }, actorName: ALERT_AUTHOR.name, actorEmail: c.address, _master: master });
    return { ok: true, mode, action: canMove ? "comment+waiting" : "comment", ticket: t.shortId, store: label };
  }

  /* ---- cameras offline, ticket already open: comment ---- */
  if (open) {
    const t = open.ticket;
    const cams = mergeCameras((t.dtiqAlert || {}).cameras, alert, now);
    const text = `360iQ: offline — ${alert.cameras.join(", ")}.`;
    const comment = alertComment(alert, text);
    const updated = {
      ...t,
      comments: [...arr(t.comments), comment],
      dtiqAlert: { ...(t.dtiqAlert || {}), location: alert.location, cameras: cams, lastAlertAt: now, messageIds: [...arr((t.dtiqAlert || {}).messageIds), alertKey].filter(Boolean).slice(-50) },
      updatedAt: now,
    };
    console.log(TAG, mode, "offline → comment:", t.shortId, label, alert.cameras.join(", "));
    if (!c.enabled) return { ok: true, mode, action: "comment", ticket: t.shortId, store: label, text };
    await writeMaster(c, { [`${TICKETS_NODE}/${open.id}`]: updated });
    if (notify) await notify({ event: "comment", ticketId: open.id, ticket: updated, comment: { by: comment.by, text, ts: comment.ts }, actorName: ALERT_AUTHOR.name, actorEmail: c.address, _master: master });
    return { ok: true, mode, action: "comment", ticket: t.shortId, store: label };
  }

  /* ---- cameras offline, nothing open: new ticket ---- */
  const cat = cameraCategory(master, st);
  const { shortId, seqPath, n } = nextShortId(master, st);
  const id = uid();
  const ticket = {
    shortId, shareToken: shareToken(), storeId,
    category: cat.category, subcategory: cat.subcategory, categoryLabel: cat.categoryLabel,
    priority: priorityFor(alert),
    description: describeNew(alert, st),
    photos: [],
    status: "unassigned",
    assignedVendorId: null, assignedCoachId: null, assignedManagerStoreId: null, assignedTechId: null,
    createdBy: c.address, createdByRole: ALERT_AUTHOR.role, createdByName: ALERT_AUTHOR.name,
    createdAt: now, updatedAt: now,
    source: "360iq-alert",
    dtiqAlert: { location: alert.location, cameras: mergeCameras({}, alert, now), firstAlertAt: now, lastAlertAt: now, messageIds: [alertKey].filter(Boolean) },
    activity: [{ ts: now, by: ALERT_AUTHOR.name, role: ALERT_AUTHOR.role, action: "created", note: "Opened automatically from a DTiQ 360iQ camera alert" }],
    comments: [],
  };
  console.log(TAG, mode, "offline → NEW ticket:", shortId, label, cat.categoryLabel, alert.cameras.join(", "));
  if (!c.enabled) return { ok: true, mode, action: "create", ticket: shortId, store: label, category: cat.categoryLabel, priority: ticket.priority };

  await writeMaster(c, { [seqPath]: n });                        // reserve the number first, as the app does
  await writeMaster(c, { [`${TICKETS_NODE}/${id}`]: ticket });
  if (notify) await notify({ event: "created", ticketId: id, ticket, actorName: ALERT_AUTHOR.name, actorEmail: c.address, _master: master });
  return { ok: true, mode, action: "create", ticket: shortId, store: label };
}

module.exports = {
  handleDtiqAlert,
  isDtiqAlert,
  // exported for the tests in test/dtiq-alerts.test.js
  _internals: { isAuthentic, isForwardedAlert, parseAlert, htmlToText, matchStore, cameraCategory, findOpenTicket, nextShortId, mergeCameras, allOnline },
};
