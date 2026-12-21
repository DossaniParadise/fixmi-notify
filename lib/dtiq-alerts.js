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
 *     · WHOLE STORE DOWN (the alert lists every camera the store has, per
 *       lib/dtiq-camera-counts.js): ONE "System down" ticket, Emergency
 *       priority, listing every camera (Usman, Dec 21).
 *     · Otherwise (some cameras): a NEW IT → Camera ticket per camera
 *       (Unassigned, Normal), numbered exactly like a ticket typed into
 *       FixMi (e.g. 25290-IT-0007).
 *     · Tickets people typed in are never touched, even if they are about
 *       the same camera.
 *     · A camera already on an open alert ticket doesn't get a second one.
 *
 *   Cameras REGAINED connection
 *     · Comments on the open ALERT ticket that lists those cameras.
 *     · When every camera on the ticket is back, marks it Finished
 *       (Usman, Dec 18). A person still closes it.
 *     · A "System down" ticket gets one comment per alert ("9 of 14 back")
 *       with no email; the email goes out when it is marked Finished.
 *     · Finished tickets are never touched again. If the store drops again
 *       later, that is a new ticket.
 *     · No open alert ticket?  Nothing to do; logged only.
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
 *   DTIQ_ALERTS_ON_RECOVERY   optional  "finished" (default) or "comment"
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
const CAMERA_COUNTS = require("./dtiq-camera-counts.js");

const TAG = "[dtiq-alerts]";
const TICKETS_NODE = "maintenanceTickets";
const SEQ_NODE = "admins/ticketSeq";
/* "finished" is NOT open: a Finished ticket is never commented on or reused
   (Hooks, Dec 20: a second outage's recovery commented on all 14 Finished
   tickets from the first one and sent 14 emails). */
const OPEN_STATUSES = ["unassigned", "assigned", "dispatched", "waiting", "in_progress"];

/* Who the ticket says it came from. Shown in FixMi as "Opened by". */
const ALERT_AUTHOR = {
  name: "360iQ Alerts (automatic)",
  role: "system",
  /* Deliberately NOT an email address. The notifier emails a ticket's
     "reported by" address; if that were the alerts address, FixMi's own
     ticket emails would come straight back in here. */
  id: "360iq-alerts",
};

const cfg = () => ({
  enabled: process.env.DTIQ_ALERTS_ENABLED === "1",
  address: lc(process.env.DTIQ_ALERTS_ADDRESS || "dtiq-alerts@reply.dossaniparadise.com"),
  senders: String(process.env.DTIQ_ALERTS_SENDERS || "360iqsystem@dtiq.com").split(",").map(lc).filter(Boolean),
  forwarders: String(process.env.DTIQ_ALERTS_FORWARDERS || "itsupport@dossaniparadise.com").split(",").map(lc).filter(Boolean),
  fallbackTo: process.env.DTIQ_ALERTS_FALLBACK_TO || "itsupport@dossaniparadise.com",
  onRecovery: lc(process.env.DTIQ_ALERTS_ON_RECOVERY || "finished") === "comment" ? "comment" : "finished",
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

function isToAlertsAddress(payload, c = cfg()) { return sentToAlerts(payload, c); }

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
function words(s) { return lc(s).replace(/['\u2019]/g, "").replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter(w => w.length > 2); }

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

  // Every number in the name, longest first: "BK - 28591 (Temple 31'st)" tries
  // 28591 before 31, so a street number in the brackets can't win.
  const nums = [...new Set(want.match(/\d{1,6}/g) || [])].sort((a, b) => b.length - a.length);
  let tie = null;
  for (const num of nums) {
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
    if (hits.length > 1 && !tie) tie = { storeId: null, how: `store number ${num} matches ${hits.length} stores` };
  }
  if (tie) return tie;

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
function isAlertTicket(t) {
  return !!(t && t.source === "360iq-alert" && OPEN_STATUSES.includes(t.status));
}
/* Open tickets THIS FILE opened at the store that list any of these cameras.
   Tickets people typed in are never touched: an alert always gets its own
   ticket (Usman, Dec 18: "only make new tickets"). */
function alertTicketsFor(master, storeId, cameras) {
  const want = cameras.map(lc);
  return Object.entries(master[TICKETS_NODE] || {})
    .filter(([, t]) => isAlertTicket(t) && t.storeId === storeId)
    .filter(([, t]) => camNames((t.dtiqAlert || {}).cameras).some(n => want.includes(lc(n))))
    .map(([id, t]) => ({ id, ticket: t }));
}
/* Cameras already offline on an open alert ticket — a repeat of the same
   alert must not open a second ticket for them. */
function alreadyOffline(master, storeId) {
  const out = new Set();
  Object.values(master[TICKETS_NODE] || {}).forEach(t => {
    if (!isAlertTicket(t) || t.storeId !== storeId) return;
    Object.entries((t.dtiqAlert || {}).cameras || {}).forEach(([k, v]) => { if (v && v.state === "offline") out.add(lc(v.name || k)); });
  });
  return out;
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
/* 360iQ sends alerts in bursts (14 within six seconds on Dec 17), and the
   database answers some of a burst with HTTP 500 "Failed to write to
   database". So a failed write is tried up to 4 times, waiting a little
   longer each time, before giving up. */
async function writeMaster(c, updates) {
  let last = "";
  for (let attempt = 1; attempt <= 4; attempt++) {
    const r = await fetch(c.masterUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: c.writePass, updates }),
    });
    if (r.ok) return;
    last = `HTTP ${r.status} ${(await r.text().catch(() => "")).slice(0, 160)}`;
    if (r.status < 500 || attempt === 4) break;                       // a 4xx won't fix itself
    console.warn(TAG, `write failed (${last}), retry ${attempt} of 3`);
    await new Promise(ok => setTimeout(ok, attempt * 1500 + Math.floor(Math.random() * 1000)));
  }
  throw new Error(`write failed (${last})`);
}

/* Update an existing ticket by writing ONLY what changed: the new comment
   (and activity entry), dtiqAlert, updatedAt and any status fields. The whole
   ticket is never sent back, so nothing someone else changed a moment ago is
   overwritten, and an old ticket the database will not accept whole (two did
   this on the first live run) can still take a comment. */
function slotFor(list, item) {
  // Arrays get the next index; an object keyed by id gets the item's own id.
  return Array.isArray(list) || list == null ? String(arr(list).length) : String(item.id || uid());
}
function ticketPatch(id, t, { comment, activity, fields }) {
  const base = `${TICKETS_NODE}/${id}`;
  const up = {};
  if (comment) up[`${base}/comments/${slotFor(t.comments, comment)}`] = comment;
  if (activity) up[`${base}/activity/${slotFor(t.activity, activity)}`] = activity;
  Object.entries(fields || {}).forEach(([k, v]) => { up[`${base}/${k}`] = v; });
  return up;
}

function storeLabelOf(st, fallback) {
  return (st && (st.storeName || st.name)) || fallback || "this store";
}

function describeNew(alert) {
  return `Camera offline: ${alert.cameras.join(", ")}.\n` +
    "From a 360iQ alert. Check power/cable, or call DTiQ 1-800-933-8388 (opt 1).";
}
function describeSystemDown(alert) {
  return `SYSTEM DOWN: all ${alert.cameras.length} cameras offline.\n` +
    `Cameras: ${alert.cameras.join(", ")}.\n` +
    "From a 360iQ alert. The whole store dropped at once, so it is usually the camera recorder (NVR) power or the store's internet. " +
    "Check both, or call DTiQ 1-800-933-8388 (opt 1).";
}

/* One camera down is "normal" (Usman, Dec 18: "individual cameras is
   normal"). The whole store down is "emergency" and one ticket (Dec 21). */
function priorityFor(systemDown) {
  return systemDown ? "emergency" : "normal";
}

/* How many cameras the store has in 360iQ (lib/dtiq-camera-counts.js), or 0
   if it isn't listed. Names are compared without case, spaces or punctuation;
   failing that, by the store number in the name. */
function squash(s) { return lc(s).replace(/[^a-z0-9]+/g, ""); }
function cameraTotal(location) {
  const want = squash(location);
  for (const [name, n] of Object.entries(CAMERA_COUNTS)) if (squash(name) === want) return Number(n) || 0;
  const num = [...(String(location).match(/\d{3,6}/g) || [])].sort((a, b) => b.length - a.length)[0];
  if (!num) return 0;
  const hits = Object.entries(CAMERA_COUNTS).filter(([name]) => (String(name).match(/\d{3,6}/g) || []).some(d => Number(d) === Number(num)));
  return hits.length === 1 ? Number(hits[0][1]) || 0 : 0;
}
/* Every camera the store has is in this one alert. 360iQ lists a camera once
   per tile, so duplicate names ("Default" x6) still count once each. */
function isWholeStore(alert) {
  const total = cameraTotal(alert.location);
  return total > 0 && alert.cameras.length >= total;
}
function isSystemDownTicket(t) { return !!(t && t.dtiqAlert && t.dtiqAlert.systemDown); }

/* Camera states kept on the ticket, so a later "regained" can tell whether
   everything on this ticket is back. { "<camera>": { state, at } } */
/* The database refuses . $ # [ ] / in a field name, and 360iQ camera names
   contain slashes ("Back Door/Menu Board"). So each camera is stored under a
   safe key, with its real name inside. */
function camKey(name) { return lc(name).replace(/[.$#[\]/]/g, "_"); }
function camNames(cams) { return Object.entries(cams || {}).map(([k, v]) => (v && v.name) || k); }
function mergeCameras(prev, alert, at) {
  const out = { ...(prev || {}) };
  alert.cameras.forEach(name => { out[camKey(name)] = { name, state: alert.kind === "online" ? "online" : "offline", at }; });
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
    email: ALERT_AUTHOR.id,
    text,
    ts: Date.now(),
    viaEmail: true,
    source: "360iq-alert",
  };
}

/* ─────────────────────────────────────────────────────────────────────────
   7b. SPLITTING OLDER TICKETS — one camera per ticket.
   Before Dec 18 an alert listing several cameras opened ONE ticket for all of
   them. Usman (Dec 18): "each downed camera should be its own ticket because
   1 might be resolved differently than the other." So any open alert ticket
   that still lists more than one camera is split:
     - the ticket keeps its first still-offline camera (and its number);
     - every other camera moves to a NEW ticket, which gets a copy of the
       comments that name that camera (screenshots included), and is marked
       Finished straight away if that camera is already back online;
     - the old ticket gets a comment saying where each camera went.
   It runs at the start of every alert, so it happens on the next alert that
   comes in. No ticket emails are sent for a split.
   ───────────────────────────────────────────────────────────────────────── */
async function splitMultiCameraTickets(c, master, mode) {
  const tickets = master[TICKETS_NODE] || (master[TICKETS_NODE] = {});
  const done = [];
  for (const [id, t] of Object.entries(tickets)) {
    if (!isAlertTicket(t) || isSystemDownTicket(t)) continue;           // a System down ticket stays whole
    // One camera can appear twice on tickets made before Dec 18 ~9:15 AM (stored
    // under its plain name and again under a safe key). Keep the newest entry.
    const byName = new Map();
    Object.entries((t.dtiqAlert || {}).cameras || {}).forEach(([k, v]) => {
      const nm = lc((v && v.name) || k);
      const prev = byName.get(nm);
      if (!prev || ((v && v.at) || 0) >= ((prev[1] && prev[1].at) || 0)) byName.set(nm, [camKey((v && v.name) || k), v]);
    });
    const cams = [...byName.values()];
    if (cams.length < 2) {
      // Tidy-up only: one camera per ticket is always "normal" priority.
      if (t.priority === "urgent") {
        console.log(TAG, mode, "priority → normal (one camera):", t.shortId);
        if (c.enabled) await writeMaster(c, { [`${TICKETS_NODE}/${id}/priority`]: "normal" });
        tickets[id] = { ...t, priority: "normal" };
      }
      continue;
    }
    const keepIdx = Math.max(0, cams.findIndex(([, v]) => v && v.state === "offline"));
    const [keepKey, keepCam] = cams[keepIdx];
    const st = (master.restaurants || {})[t.storeId] || {};
    const now = Date.now();
    const moved = [];
    for (const [k, cam] of cams) {
      if (k === keepKey) continue;
      const name = (cam && cam.name) || k;
      const { shortId, seqPath, n } = nextShortId(master, st);
      const nid = uid();
      const online = cam && cam.state === "online";
      const copied = arr(t.comments)
        .filter(x => x && typeof x.text === "string" && lc(x.text).includes(lc(name)))
        .map(x => ({ ...x, id: uid() }));
      const nt = {
        shortId, shareToken: shareToken(), storeId: t.storeId,
        category: t.category, subcategory: t.subcategory || null, categoryLabel: t.categoryLabel,
        priority: "normal",
        description: describeNew({ cameras: [name] }),
        photos: [],
        status: online ? "finished" : "unassigned",
        ...(online ? { finishedAt: now } : {}),
        assignedVendorId: null, assignedCoachId: null, assignedManagerStoreId: null, assignedTechId: null,
        createdBy: ALERT_AUTHOR.id, createdByRole: ALERT_AUTHOR.role, createdByName: ALERT_AUTHOR.name,
        createdAt: t.createdAt || now, updatedAt: now,
        source: "360iq-alert",
        splitFrom: t.shortId,
        dtiqAlert: { ...(t.dtiqAlert || {}), cameras: { [k]: cam } },
        activity: [
          { ts: now, by: ALERT_AUTHOR.name, role: ALERT_AUTHOR.role, action: "created", note: `Split from ${t.shortId}: one camera per ticket` },
          ...(online ? [{ ts: now, by: ALERT_AUTHOR.name, role: ALERT_AUTHOR.role, action: "status", toStatus: "finished", note: "Already back online per 360iQ" }] : []),
        ],
        comments: copied,
      };
      console.log(TAG, mode, "split:", t.shortId, "→", shortId, name, online ? "(already back online → Finished)" : "");
      moved.push(`${name} → ${shortId}`);
      if (c.enabled) {
        await writeMaster(c, { [seqPath]: n });
        await writeMaster(c, { [`${TICKETS_NODE}/${nid}`]: nt });
      }
      tickets[nid] = nt;                                               // so the next number and later steps see it
      (master.admins = master.admins || {}).ticketSeq = { ...((master.admins || {}).ticketSeq || {}), [seqPath.split("/").pop()]: n };
    }
    const keepName = (keepCam && keepCam.name) || keepKey;
    const keepOnline = keepCam && keepCam.state === "online";
    const text = `Split: one camera per ticket. ${moved.join("; ")}. This ticket is now for ${keepName}.` + (keepOnline ? " It is back online — marked Finished." : "");
    const comment = alertComment({}, text);
    const fields = {
      priority: "normal",
      description: describeNew({ cameras: [keepName] }),
      dtiqAlert: { ...(t.dtiqAlert || {}), cameras: { [keepKey]: keepCam } },
      updatedAt: now,
      ...(keepOnline && t.status !== "finished" ? { status: "finished", finishedAt: now } : {}),
    };
    const activity = keepOnline ? { ts: now, by: ALERT_AUTHOR.name, role: ALERT_AUTHOR.role, action: "status", toStatus: "finished", note: "Back online per 360iQ" } : null;
    if (c.enabled) await writeMaster(c, ticketPatch(id, t, { comment, activity, fields }));
    tickets[id] = { ...t, ...fields, comments: [...arr(t.comments), comment], ...(activity ? { activity: [...arr(t.activity), activity] } : {}) };
    done.push({ ticket: t.shortId, kept: keepName, moved });
  }
  return done;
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

  // Older tickets that list several cameras → one ticket per camera (section 7b).
  try { await splitMultiCameraTickets(c, master, mode); }
  catch (e) { console.error(TAG, "split of older multi-camera tickets failed:", e.message); }

  const { storeId, how } = matchStore(master, alert.location);
  if (!storeId) {
    console.warn(TAG, mode, "UNMATCHED location:", JSON.stringify(alert.location), "-", how);
    if (c.enabled) await sendFallback(c, alert, how);
    return { ok: false, mode, unmatched: alert.location, reason: how };
  }
  const st = (master.restaurants || {})[storeId] || {};
  const label = storeLabelOf(st, alert.location);
  const now = Date.now();

  // Same alert delivered twice (Postmark retry, or forwarded twice): once only.
  const seen = Object.values(master[TICKETS_NODE] || {})
    .find(t => t && t.source === "360iq-alert" && t.storeId === storeId && arr((t.dtiqAlert || {}).messageIds).includes(alertKey));
  if (alertKey && seen) return { ignored: true, reason: "already handled", ticket: seen.shortId };

  /* ---- unknown alert type: keep it, never act on it automatically ---- */
  if (alert.kind === "unknown") {
    console.warn(TAG, mode, "alert type not recognised for", label, "-", payload.Subject);
    if (c.enabled) await sendFallback(c, alert, "the alert wording was not 'lost connection' or 'regained connection'");
    return { ok: false, mode, reason: "alert type not recognised", store: label };
  }

  /* ---- cameras back online: note it on the alert ticket(s) that list them ---- */
  if (alert.kind === "online") {
    const hits = alertTicketsFor(master, storeId, alert.cameras);
    if (!hits.length) {
      console.log(TAG, mode, "back online, no open alert ticket:", label, alert.cameras.join(", "));
      return { ok: true, mode, action: "none", reason: "back online and no open alert ticket", store: label };
    }
    const done = [];
    for (const { id, ticket: t } of hits) {
      const mine = alert.cameras.filter(n => camNames((t.dtiqAlert || {}).cameras).map(lc).includes(lc(n)));
      const cams = mergeCameras((t.dtiqAlert || {}).cameras, { ...alert, cameras: mine }, now);
      const canMove = c.onRecovery === "finished" && allOnline(cams) && t.status !== "finished";
      const many = Object.keys(cams).length > 1;                       // older tickets list several cameras
      const sys = isSystemDownTicket(t);
      const camList = Object.values(cams);
      const backN = camList.filter(x => x && x.state === "online").length;
      const stillOff = camList.filter(x => x && x.state !== "online").map(x => x.name);
      const text = sys
        ? `Back online: ${mine.join(", ")}. ${backN} of ${camList.length} cameras back.` +
          (canMove ? " All cameras back — marked Finished." : ` Still offline: ${stillOff.join(", ")}.`)
        : `Back online: ${mine.join(", ")}.` + (canMove ? (many ? " All cameras back — marked Finished." : " Marked Finished.") : "");
      const comment = alertComment(alert, text);
      const activity = canMove ? { ts: now, by: ALERT_AUTHOR.name, role: ALERT_AUTHOR.role, action: "status", toStatus: "finished", note: "Back online per 360iQ" } : null;
      const fields = {
        dtiqAlert: { ...(t.dtiqAlert || {}), cameras: cams, lastAlertAt: now, messageIds: [...arr((t.dtiqAlert || {}).messageIds), alertKey].filter(Boolean).slice(-50) },
        updatedAt: now,
        ...(canMove ? { status: "finished", finishedAt: now } : {}),       // same fields FixMi sets when someone marks a ticket Finished
      };
      const updated = { ...t, ...fields, comments: [...arr(t.comments), comment], ...(activity ? { activity: [...arr(t.activity), activity] } : {}) };
      console.log(TAG, mode, canMove ? "back online → Finished:" : "back online → comment:", t.shortId, label, mine.join(", "));
      done.push({ ticket: t.shortId, action: canMove ? "comment+finished" : "comment" });
      if (!c.enabled) continue;
      await writeMaster(c, ticketPatch(id, t, { comment, activity, fields }));
      // A System down ticket only emails when it is Finished, not on each partial recovery.
      if (notify && (canMove || !sys)) await notify(canMove
        ? { event: "status", ticketId: id, ticket: updated, prevStatus: t.status, actorName: ALERT_AUTHOR.name, actorEmail: ALERT_AUTHOR.id, _master: master }
        : { event: "comment", ticketId: id, ticket: updated, comment: { by: comment.by, text, ts: comment.ts }, actorName: ALERT_AUTHOR.name, actorEmail: ALERT_AUTHOR.id, _master: master });
    }
    return { ok: true, mode, action: done.map(d => d.action).join(","), tickets: done, store: label };
  }

  /* ---- cameras offline: ONE NEW ticket PER CAMERA not already on an open alert ticket ----
     Each camera gets its own ticket because each one may be fixed a different
     way (one needs a cable, another a DTiQ call). Each one is "normal" priority. */
  const known = alreadyOffline(master, storeId);
  const fresh = alert.cameras.filter(n => !known.has(lc(n)));
  if (!fresh.length) {
    console.log(TAG, mode, "offline, already on an open alert ticket:", label, alert.cameras.join(", "));
    return { ok: true, mode, action: "none", reason: "these cameras are already on an open alert ticket", store: label };
  }
  const cat = cameraCategory(master, st);
  const first = nextShortId(master, st);

  /* ---- WHOLE STORE DOWN: one Emergency ticket for all of it ---- */
  if (isWholeStore(alert)) {
    const id = uid();
    const ticket = {
      shortId: first.shortId, shareToken: shareToken(), storeId,
      category: cat.category, subcategory: cat.subcategory, categoryLabel: cat.categoryLabel,
      priority: priorityFor(true),
      description: describeSystemDown(alert),
      photos: [],
      status: "unassigned",
      assignedVendorId: null, assignedCoachId: null, assignedManagerStoreId: null, assignedTechId: null,
      createdBy: ALERT_AUTHOR.id, createdByRole: ALERT_AUTHOR.role, createdByName: ALERT_AUTHOR.name,
      createdAt: now, updatedAt: now,
      source: "360iq-alert",
      dtiqAlert: { location: alert.location, systemDown: true, cameras: mergeCameras({}, alert, now), firstAlertAt: now, lastAlertAt: now, messageIds: [alertKey].filter(Boolean) },
      activity: [{ ts: now, by: ALERT_AUTHOR.name, role: ALERT_AUTHOR.role, action: "created", note: `From a 360iQ alert: all ${alert.cameras.length} cameras offline (system down)` }],
      comments: [],
    };
    console.log(TAG, mode, "offline, WHOLE STORE → NEW System down ticket:", first.shortId, label, `${alert.cameras.length} cameras`, "emergency");
    if (c.enabled) {
      await writeMaster(c, { [first.seqPath]: first.n });
      await writeMaster(c, { [`${TICKETS_NODE}/${id}`]: ticket });
      if (notify) await notify({ event: "created", ticketId: id, ticket, actorName: ALERT_AUTHOR.name, actorEmail: ALERT_AUTHOR.id, _master: master });
    }
    return { ok: true, mode, action: "create", systemDown: true, ticket: first.shortId, tickets: [{ ticket: first.shortId, camera: "ALL" }], store: label, category: cat.categoryLabel, priority: "emergency" };
  }

  const priority = priorityFor(false);
  const made = [];
  for (let i = 0; i < fresh.length; i++) {
    const camAlert = { ...alert, cameras: [fresh[i]] };
    const n = first.n + i;
    const shortId = first.shortId.replace(/-\d+$/, "-" + pad4(n));
    const id = uid();
    const ticket = {
      shortId, shareToken: shareToken(), storeId,
      category: cat.category, subcategory: cat.subcategory, categoryLabel: cat.categoryLabel,
      priority,
      description: describeNew(camAlert),
      photos: [],
      status: "unassigned",
      assignedVendorId: null, assignedCoachId: null, assignedManagerStoreId: null, assignedTechId: null,
      createdBy: ALERT_AUTHOR.id, createdByRole: ALERT_AUTHOR.role, createdByName: ALERT_AUTHOR.name,
      createdAt: now, updatedAt: now,
      source: "360iq-alert",
      dtiqAlert: { location: alert.location, cameras: mergeCameras({}, camAlert, now), firstAlertAt: now, lastAlertAt: now, messageIds: [alertKey].filter(Boolean) },
      activity: [{ ts: now, by: ALERT_AUTHOR.name, role: ALERT_AUTHOR.role, action: "created", note: "From a 360iQ camera alert" }],
      comments: [],
    };
    console.log(TAG, mode, "offline → NEW ticket:", shortId, label, cat.categoryLabel, fresh[i]);
    made.push({ ticket: shortId, camera: fresh[i] });
    if (!c.enabled) continue;
    await writeMaster(c, { [first.seqPath]: n });                  // reserve the number first, as the app does
    await writeMaster(c, { [`${TICKETS_NODE}/${id}`]: ticket });
    if (notify) await notify({ event: "created", ticketId: id, ticket, actorName: ALERT_AUTHOR.name, actorEmail: ALERT_AUTHOR.id, _master: master });
  }
  return { ok: true, mode, action: "create", ticket: made[0].ticket, tickets: made, store: label, category: cat.categoryLabel, priority };
}

module.exports = {
  handleDtiqAlert,
  isDtiqAlert,
  isToAlertsAddress,
  // exported for the tests in test/dtiq-alerts.test.js
  _internals: { isAuthentic, isForwardedAlert, ticketPatch, parseAlert, htmlToText, matchStore, cameraCategory, alertTicketsFor, alreadyOffline, nextShortId, mergeCameras, allOnline, splitMultiCameraTickets, cameraTotal, isWholeStore },
};
