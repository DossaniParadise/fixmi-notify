/**
 * LeadMi sign-in by emailed code.
 *
 * LeadMi (https://dossaniparadise.github.io/DPM-LeadMi/) is a static page, so it
 * can't send email or keep a code secret. This function does both:
 *
 *   POST { action: "status" }                → { ready }  (is the server set up?)
 *   POST { action: "send",   email }         → emails a 6-digit code if the email is in FindMi
 *   POST { action: "verify", email, code }   → { token, role } on the right code
 *
 * `token` is a Firebase custom token for project dpm-trainmi. LeadMi signs in
 * with it (signInWithCustomToken), so Firestore sees a signed-in user and the
 * database rules can require one.
 *
 * Codes: 6 random digits, good for 10 minutes, 5 wrong tries and the code is
 * burnt, at most 5 codes per email per hour, and 30 s between sends. Only a
 * salted SHA-256 of the code is stored, in Firestore login_codes/{hash of email}.
 * The service account bypasses the database rules, so the rules should deny
 * login_codes to browsers.
 *
 * Who may sign in is decided here from the FindMi alignment master, in the same
 * order LeadMi checks roles: viewer, support, admin, FindMi support staff,
 * director, district manager, store. Unknown emails get no code.
 *
 * No dependencies: the Google OAuth and Firebase custom-token JWTs are signed
 * with node's crypto.
 *
 * ── ENVIRONMENT VARIABLES ───────────────────────────────────────────────────
 *   POSTMARK_TOKEN            required  (already set for FixMi)
 *   LEADMI_SERVICE_ACCOUNT    required  the whole service-account JSON for dpm-trainmi
 *                                       (Firebase console → Project settings → Service accounts
 *                                       → Generate new private key)
 *   LEADMI_FROM               optional  default FIXMI_FROM, then "randm@dossaniparadise.com"
 *   LEADMI_APP_URL            optional  default "https://dossaniparadise.github.io/DPM-LeadMi/"
 *   FIXMI_MASTER_URL          optional  default the dpm-alignment endpoint
 *   LEADMI_ALLOW_ORIGIN       optional  default "*"
 *   FIXMI_STREAM              optional  Postmark message stream, default "outbound"
 */

const crypto = require("crypto");

const DEFAULTS = {
  from: "randm@dossaniparadise.com",
  appUrl: "https://dossaniparadise.github.io/DPM-LeadMi/",
  masterUrl: "https://alignment-api-khaki.vercel.app/api/dpm-alignment",
  stream: "outbound",
};
const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_TRIES = 5;
const MAX_SENDS_PER_HOUR = 5;
const RESEND_GAP_MS = 30 * 1000;

// Kept in step with LeadMi's index.html (ADMIN_EMAILS, SUPPORT_STAFF, VIEWER_STAFF).
const ADMIN_EMAILS = ["itsupport@dossaniparadise.com", "rahim@dossaniparadise.com"];
const SUPPORT_STAFF = ["karim@dossaniparadise.com"];
const VIEWER_STAFF = ["armaan@dossaniparadise.com"];

const lc = v => String(v || "").trim().toLowerCase();
const vals = o => (o && typeof o === "object" ? Object.values(o) : []).filter(x => x && typeof x === "object");
const b64u = b => Buffer.from(b).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
const sha256 = s => crypto.createHash("sha256").update(s).digest("hex");
const esc = v => String(v == null ? "" : v).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/* ---------- who is this? ---------- */
function isRestaurant(r) {
  const d = String(r.division || "").trim();
  if (d) return d === "bk" || d === "subway";
  return /burger\s*king|\bbk\b|subway/i.test(r.storeName || "");
}
/** The LeadMi role for an email, or null if FindMi doesn't know it. */
function roleFor(master, email) {
  const e = lc(email), M = master || {};
  if (!e || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) return null;
  const me = o => lc(o.email) === e;
  const tier = t => vals(M.admins).filter(a => lc(a.tier) === t);
  if (vals(M.viewers).concat(tier("viewer")).some(me) || VIEWER_STAFF.includes(e)) return "viewer";
  if (vals(M.supportStaff || M.support).concat(tier("support")).some(me) || SUPPORT_STAFF.includes(e)) return "support";
  if (ADMIN_EMAILS.includes(e) || vals(M.admins).some(me)) return "admin";
  if (vals(M.vps).some(me)) return "support";   // FindMi's Support Staff list (admins listed there stay admins)
  if (vals(M.directors).some(me)) return "director";
  if (vals(M.areaCoaches).some(me)) return "coach";
  if (vals(M.restaurants).filter(isRestaurant).some(me)) return "manager";
  return null;
}
function nameFor(master, email) {
  const e = lc(email), M = master || {};
  const groups = [M.vps, M.directors, M.areaCoaches, M.admins, M.viewers];
  for (const g of groups) { const hit = vals(g).find(o => lc(o.email) === e); if (hit && hit.name) return String(hit.name); }
  return "";
}

/* ---------- Google service account ---------- */
function serviceAccount() {
  const raw = process.env.LEADMI_SERVICE_ACCOUNT || "";
  if (!raw) return null;
  try {
    const sa = JSON.parse(raw.trim().startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8"));
    if (!sa.client_email || !sa.private_key || !sa.project_id) return null;
    sa.private_key = sa.private_key.replace(/\\n/g, "\n");
    return sa;
  } catch (e) { return null; }
}
function signJwt(sa, payload) {
  const head = b64u(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64u(JSON.stringify(payload));
  const sig = crypto.createSign("RSA-SHA256").update(head + "." + body).sign(sa.private_key);
  return head + "." + body + "." + b64u(sig);
}
let cachedToken = null;   // { token, exp } survives between warm invocations
async function accessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedToken.exp - 60 > now) return cachedToken.token;
  const assertion = signJwt(sa, { iss: sa.client_email, scope: "https://www.googleapis.com/auth/datastore", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 });
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=" + encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer") + "&assertion=" + assertion,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error("Google sign-in for the service account failed: " + (j.error_description || j.error || r.status));
  cachedToken = { token: j.access_token, exp: now + (j.expires_in || 3600) };
  return cachedToken.token;
}
function customToken(sa, email, role) {
  const now = Math.floor(Date.now() / 1000);
  return signJwt(sa, {
    iss: sa.client_email, sub: sa.client_email,
    aud: "https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit",
    iat: now, exp: now + 3600,
    uid: "lm_" + sha256(email).slice(0, 28),
    claims: { lmEmail: email, lmRole: role },
  });
}

/* ---------- login_codes/{id} in Firestore (REST) ---------- */
function docUrl(sa, id) { return `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents/login_codes/${id}`; }
async function readCode(sa, id) {
  const r = await fetch(docUrl(sa, id), { headers: { Authorization: "Bearer " + await accessToken(sa) } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error("Couldn't read the code store (" + r.status + ")");
  const f = (await r.json()).fields || {};
  return {
    hash: (f.hash || {}).stringValue || "",
    salt: (f.salt || {}).stringValue || "",
    exp: Number((f.exp || {}).integerValue || 0),
    tries: Number((f.tries || {}).integerValue || 0),
    sends: ((f.sends || {}).arrayValue || {}).values ? f.sends.arrayValue.values.map(v => Number(v.integerValue)) : [],
  };
}
async function writeCode(sa, id, d) {
  const fields = {
    hash: { stringValue: d.hash }, salt: { stringValue: d.salt },
    exp: { integerValue: String(d.exp) }, tries: { integerValue: String(d.tries) },
    sends: { arrayValue: { values: d.sends.map(t => ({ integerValue: String(t) })) } },
  };
  const r = await fetch(docUrl(sa, id), { method: "PATCH", headers: { Authorization: "Bearer " + await accessToken(sa), "Content-Type": "application/json" }, body: JSON.stringify({ fields }) });
  if (!r.ok) throw new Error("Couldn't save the code (" + r.status + ")");
}

/* ---------- email ---------- */
function codeEmail(code, appUrl, name) {
  const first = String(name || "").trim().split(/\s+/)[0];
  const text = `${first ? "Hi " + first + ",\n\n" : ""}Your LeadMi sign-in code is ${code}\n\nIt works for 10 minutes. If you didn't try to sign in, you can ignore this email.\n\n${appUrl}`;
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:440px;margin:0 auto;padding:24px;color:#1f2937">
  <div style="font-weight:800;letter-spacing:.08em;color:#251d7f;font-size:13px">DPM LEADMI</div>
  <p style="font-size:15px;margin:18px 0 6px">${first ? "Hi " + esc(first) + ", your" : "Your"} sign-in code is</p>
  <div style="font-size:34px;font-weight:800;letter-spacing:.3em;color:#251d7f;margin:6px 0 14px">${esc(code)}</div>
  <p style="font-size:13px;color:#6b7280;margin:0 0 18px">It works for 10 minutes. If you didn't try to sign in, you can ignore this email.</p>
  <a href="${esc(appUrl)}" style="font-size:13px;color:#251d7f">Open LeadMi</a></div>`;
  return { text, html };
}
async function sendCode(cfg, to, code, name) {
  const { text, html } = codeEmail(code, cfg.appUrl, name);
  const r = await fetch("https://api.postmarkapp.com/email", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json", "X-Postmark-Server-Token": cfg.token },
    body: JSON.stringify({ From: `DPM LeadMi <${cfg.from}>`, To: to, Subject: `${code} is your LeadMi code`, TextBody: text, HtmlBody: html, MessageStream: cfg.stream, Tag: "leadmi-login" }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.ErrorCode) throw new Error("Couldn't send the email: " + (j.Message || r.status));
}

/* ---------- handler ---------- */
module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", process.env.LEADMI_ALLOW_ORIGIN || "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });

  const cfg = {
    token: process.env.POSTMARK_TOKEN || "",
    from: process.env.LEADMI_FROM || process.env.FIXMI_FROM || DEFAULTS.from,
    appUrl: process.env.LEADMI_APP_URL || DEFAULTS.appUrl,
    masterUrl: process.env.FIXMI_MASTER_URL || DEFAULTS.masterUrl,
    stream: process.env.FIXMI_STREAM || DEFAULTS.stream,
  };
  const sa = serviceAccount();
  let body = {};
  try { body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {}); } catch (e) { return res.status(400).json({ error: "Bad request" }); }
  const action = String(body.action || "");

  if (action === "status") return res.status(200).json({ ready: !!(cfg.token && sa), postmark: !!cfg.token, serviceAccount: !!sa });
  if (!cfg.token || !sa) return res.status(503).json({ error: "setup", message: "Code sign-in isn't set up on the server yet." });

  const email = lc(body.email);
  try {
    const master = await (await fetch(cfg.masterUrl, { cache: "no-store" })).json();
    const role = roleFor(master, email);
    if (!role) return res.status(404).json({ error: "unknown", message: "We couldn't find that email in FindMi. Check it's the email on file." });
    const id = sha256("leadmi-login:" + email);
    const now = Date.now();

    if (action === "send") {
      const prev = await readCode(sa, id);
      const sends = (prev ? prev.sends : []).filter(t => now - t < 3600 * 1000);
      if (sends.length && now - Math.max(...sends) < RESEND_GAP_MS) return res.status(429).json({ error: "wait", message: "A code was just sent. Wait a few seconds, then try again." });
      if (sends.length >= MAX_SENDS_PER_HOUR) return res.status(429).json({ error: "limit", message: "Too many codes for this email. Try again in an hour." });
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
      const salt = crypto.randomBytes(16).toString("hex");
      await writeCode(sa, id, { hash: sha256(salt + code), salt, exp: now + CODE_TTL_MS, tries: 0, sends: sends.concat(now) });
      await sendCode(cfg, email, code, nameFor(master, email));
      return res.status(200).json({ ok: true });
    }

    if (action === "verify") {
      const code = String(body.code || "").replace(/\D/g, "");
      const d = await readCode(sa, id);
      if (!d || !d.hash || now > d.exp) return res.status(400).json({ error: "expired", message: "That code has expired. Send a new one." });
      if (d.tries >= MAX_TRIES) return res.status(400).json({ error: "tries", message: "Too many wrong tries. Send a new code." });
      const ok = code.length === 6 && crypto.timingSafeEqual(Buffer.from(sha256(d.salt + code)), Buffer.from(d.hash));
      if (!ok) {
        await writeCode(sa, id, Object.assign({}, d, { tries: d.tries + 1 }));
        const left = MAX_TRIES - d.tries - 1;
        return res.status(400).json({ error: "wrong", message: left > 0 ? `That code isn't right. ${left} ${left === 1 ? "try" : "tries"} left.` : "That code isn't right. Send a new code." });
      }
      await writeCode(sa, id, Object.assign({}, d, { hash: "", exp: 0, tries: 0 }));   // one use
      return res.status(200).json({ token: customToken(sa, email, role), role, email });
    }

    return res.status(400).json({ error: "action must be status, send or verify" });
  } catch (e) {
    console.error("leadmi-login", e);
    return res.status(500).json({ error: "server", message: e.message || "Something went wrong." });
  }
};

module.exports._t = { roleFor, customToken, signJwt, codeEmail };
