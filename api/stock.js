/**
 * FixMi — low / out-of-stock emails for technician inventory (Van + Storage).
 *
 * POST /api/stock   (called by FixMi in the browser)
 *   { secret, items:[itemId…], techId?, ticketId?, shortId?, actorName? }
 *       Look at these items and email about any that are low or out.
 *   { secret, test:true, to:"you@…" }   one sample email to a known address
 *   { secret, ping:true }               what this function can see (no email)
 *
 * The browser only says WHICH items changed. Everything else is decided here,
 * from a fresh read of the master (past the CDN cache):
 *   • whether the item really is low or out — so a stale phone, or someone who
 *     has read the secret out of the page, cannot make it send a false alarm;
 *   • who it goes to — the addresses typed in FixMi (or Overwatch, if none),
 *     plus the technician: the van's owner, or the tech who used it;
 *   • whether it has already been sent. admins/stock/alerts/<itemId> holds when
 *     the low and the out email went; another goes only after the item has been
 *     restocked since. Two phones finishing jobs at the same moment therefore
 *     send one email, not two.
 *
 * Nothing here runs on a schedule: an email goes out when a job is finished.
 *
 * Environment (the same variables notify.js already uses — nothing new to set):
 *   FIXMI_SHARED_SECRET  POSTMARK_TOKEN  FIXMI_FROM  FIXMI_APP_URL
 *   FIXMI_MASTER_URL  FIXMI_STREAM  FIXMI_WRITE_PASSWORD  FIXMI_NOTIFY_OFF
 *   FIXMI_DRY_RUN  FIXMI_ALLOW_ORIGIN
 */
const DEFAULTS = {
  from: "randm@dossaniparadise.com",
  appUrl: "https://dossaniparadise.github.io/DPM-FixMi/",
  masterUrl: "https://alignment-api-khaki.vercel.app/api/dpm-alignment",
  stream: "outbound",
};
const lc = s => String(s || "").trim().toLowerCase();
const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = n => "$" + (Math.round((Number(n) || 0) * 100) / 100).toFixed(2);
const isEmail = e => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(e || ""));

async function readMaster(url) {
  const opts = { headers: { accept: "application/json", "cache-control": "no-cache" }, cache: "no-store" };
  const bust = url + (url.includes("?") ? "&" : "?") + "_fresh=" + Date.now().toString(36);
  const r = await fetch(bust, opts).catch(() => null);
  return (r && r.ok) ? r : fetch(url, opts);
}

/* ---- the same arithmetic the app uses ---- */
const pack = it => { const p = Math.floor(Number(it && it.pack) || 1); return p > 1 ? p : 1; };
function count(it) {
  let n = Number(it && it.qty) || 0;
  Object.values((it && it.moves) || {}).forEach(m => { n += Number(m && m.d) || 0; });
  return Math.round(n * 1000) / 1000;
}
function warnAt(it) {
  const w = Number(it && it.warn);
  if (it && it.warn !== "" && it.warn != null && isFinite(w) && w >= 0) return w;
  return pack(it) > 1 ? pack(it) : 2;
}
function qtyText(it, n) {
  const p = pack(it);
  if (p <= 1 || n <= 0) return String(Math.max(0, n));
  const packs = Math.floor(n / p), rest = n - packs * p;
  if (!packs) return `${rest} loose`;
  return `${packs} pack${packs === 1 ? "" : "s"}${rest ? ` + ${rest}` : ""}`;
}
function priceText(it) {
  const price = Number(it && it.price) || 0; if (!price) return "";
  return it.per === "each" || pack(it) === 1 ? `${money(price)} each` : `${money(price)} / pack`;
}
/* The last time the count went UP (a restock, a count that found more, the
   item being added). An alert already sent before that is spent. */
function lastRaised(it) {
  let t = Number(it && it.at) || 0;
  Object.values((it && it.moves) || {}).forEach(m => { if (m && Number(m.d) > 0 && Number(m.at) > t) t = Number(m.at); });
  return t;
}
const VAN = "van_";
function locName(master, loc) {
  if (String(loc || "").startsWith(VAN)) {
    const t = (master.repairTechnicians || {})[String(loc).slice(VAN.length)] || {};
    return `${t.name || "A technician"}'s van`;
  }
  return ((((master.admins || {}).stock || {}).locs || {})[loc] || {}).name || "Storeroom";
}

function prefsFrom(master) {
  const raw = (master.admins || {}).notifyPrefs || {};
  return {
    on: raw.on !== false,
    testMode: raw.testMode === true,
    testTo: (Array.isArray(raw.testTo) ? raw.testTo : []).map(lc).filter(isEmail),
    alwaysTo: (Array.isArray(raw.alwaysTo) ? raw.alwaysTo : []).map(lc).filter(isEmail),
  };
}
function overwatch(master) {
  return Object.values(master.admins || {})
    .filter(a => a && isEmail(a.email) && (a.tier === "overwatch" || !a.tier))
    .map(a => ({ email: lc(a.email), name: a.name || a.email, role: "Overwatch" }));
}
function knownAddresses(master, prefs) {
  const known = new Set([...(prefs.testTo || []), ...(prefs.alwaysTo || [])]);
  [master.admins, master.directors, master.areaCoaches, master.repairTechnicians, master.restaurants]
    .forEach(g => Object.values(g || {}).forEach(o => { const e = lc(o && o.email); if (e) known.add(e); }));
  const st = (((master.admins || {}).stock || {}).settings || {}).to;
  if (Array.isArray(st)) st.forEach(e => known.add(lc(e)));
  return known;
}

/* ---- the email ---- */
function body({ master, rows, ctx, appUrl, test, person }) {
  const out = rows.filter(r => r.level === "out").length, low = rows.length - out;
  const subject = test ? "FixMi stock alert — test"
    : rows.length === 1
      ? `FixMi stock: ${rows[0].it.name} ${rows[0].level === "out" ? "is OUT" : "is running low"} — ${rows[0].where}`
      : `FixMi stock: ${[out ? `${out} out` : "", low ? `${low} running low` : ""].filter(Boolean).join(", ")}`;
  const line = r => {
    const it = r.it, chip = r.level === "out"
      ? `<span style="background:#fee2e2;color:#991b1b;border:1px solid #fca5a5;border-radius:99px;padding:2px 8px;font-size:11px;font-weight:700">OUT</span>`
      : `<span style="background:#ffedd5;color:#9a3412;border:1px solid #fdba74;border-radius:99px;padding:2px 8px;font-size:11px;font-weight:700">LOW</span>`;
    const img = it.photo ? `<img src="${esc(it.photo)}" width="52" height="52" style="display:block;width:52px;height:52px;object-fit:cover;border-radius:8px;border:1px solid #e5e7eb" alt="">`
      : `<div style="width:52px;height:52px;border-radius:8px;background:#f3f4f6;text-align:center;line-height:52px;font-size:22px">📦</div>`;
    const facts = [pack(it) > 1 ? `pack of ${pack(it)}` : "", priceText(it), `warn at ${warnAt(it)}`].filter(Boolean).join(" · ");
    return `<tr><td style="padding:12px 0;border-bottom:1px solid #eef0f3;width:64px;vertical-align:top">${img}</td>
      <td style="padding:12px 0 12px 12px;border-bottom:1px solid #eef0f3;vertical-align:top">
        <div style="font-size:15px;font-weight:700;color:#111827">${esc(it.name || "Item")} &nbsp;${chip}</div>
        <div style="font-size:13px;color:#374151;margin-top:3px"><b>${esc(r.where)}</b> · ${r.n <= 0 ? "none left" : `${r.n} left (${esc(qtyText(it, r.n))})`}</div>
        <div style="font-size:12px;color:#6b7280;margin-top:2px">${esc(facts)}</div></td></tr>`;
  };
  const used = ctx.shortId ? `Last used on <b>${esc(ctx.shortId)}</b>${ctx.actorName ? ` by ${esc(ctx.actorName)}` : ""}.`
    : (ctx.actorName ? `Changed by ${esc(ctx.actorName)}.` : "");
  const html = `<!doctype html><html><body style="margin:0;background:#f3f4f6;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f6;padding:24px 0"><tr><td align="center">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#fff;border-radius:12px;overflow:hidden;border:1px solid #e5e7eb">
  <tr><td style="background:#1d76bb;padding:14px 24px;color:#fff;font-size:13px;font-weight:700;letter-spacing:.06em;text-transform:uppercase">FixMi &nbsp;·&nbsp; Inventory</td></tr>
  ${test ? `<tr><td style="background:#fffbeb;border-bottom:1px solid #fde68a;padding:11px 24px;font-size:12.5px;color:#92400e"><b>Test.</b> This is what a stock alert looks like${person ? ` — sent to ${esc(person)} only` : ""}. Nothing is actually low because of this email.</td></tr>` : ""}
  ${ctx.testBanner ? `<tr><td style="background:#fffbeb;border-bottom:1px solid #fde68a;padding:11px 24px;font-size:12.5px;color:#92400e"><b>Test mode.</b> Live, this would have gone to ${esc(ctx.testBanner)}.</td></tr>` : ""}
  <tr><td style="padding:20px 24px 4px">
    <div style="font-size:18px;font-weight:800;color:#111827">${rows.length === 1 ? (rows[0].level === "out" ? "Out of stock" : "Running low") : "Stock to buy"}</div>
    ${used ? `<div style="font-size:13px;color:#6b7280;margin-top:4px">${used}</div>` : ""}
  </td></tr>
  <tr><td style="padding:4px 24px 8px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows.map(line).join("")}</table></td></tr>
  <tr><td style="padding:8px 24px 22px"><a href="${esc(appUrl)}" style="display:inline-block;background:#1d76bb;color:#fff;text-decoration:none;font-weight:700;font-size:14px;padding:10px 16px;border-radius:9px">Open inventory in FixMi</a>
    <div style="font-size:12px;color:#9ca3af;margin-top:10px">You get one email when an item reaches its warn level and one when it runs out. After it is restocked, the next drop sends again.</div></td></tr>
  <tr><td style="background:#f9fafb;border-top:1px solid #e5e7eb;padding:14px 24px;font-size:12px;color:#9ca3af">Dossani Paradise · Repair &amp; Maintenance</td></tr>
</table></td></tr></table></body></html>`;
  const text = [
    test ? "TEST — this is what a stock alert looks like." : "",
    rows.map(r => `${r.level === "out" ? "OUT " : "LOW "} ${r.it.name} — ${r.where} — ${r.n <= 0 ? "none left" : r.n + " left (" + qtyText(r.it, r.n) + ")"}${priceText(r.it) ? " — " + priceText(r.it) : ""}`).join("\n"),
    "", used.replace(/<[^>]+>/g, ""), "", appUrl,
  ].filter(s => s !== null).join("\n");
  return { subject, html, text };
}

async function sendBatch(cfg, messages) {
  if (cfg.dryRun) return { ok: true, sent: messages.length, failed: [], dryRun: true };
  const pm = await fetch("https://api.postmarkapp.com/email/batch", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json", "X-Postmark-Server-Token": cfg.token },
    body: JSON.stringify(messages),
  });
  const list = await pm.json().catch(() => []);
  const arr = Array.isArray(list) ? list : [list];
  const failed = pm.ok ? arr.filter(x => x && x.ErrorCode).map(x => ({ code: x.ErrorCode, message: x.Message })) : [{ status: pm.status, detail: arr }];
  const sent = pm.ok ? arr.filter(x => x && !x.ErrorCode).length : 0;
  return { ok: sent > 0 && !failed.length, sent, failed };
}

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", process.env.FIXMI_ALLOW_ORIGIN || "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  try {
    const b = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    const want = process.env.FIXMI_SHARED_SECRET || "";
    if (!want) return res.status(500).json({ error: "FIXMI_SHARED_SECRET is not set on this Vercel project" });
    if (b.secret !== want) return res.status(401).json({ error: "bad secret" });
    const cfg = {
      token: process.env.POSTMARK_TOKEN || "",
      from: process.env.FIXMI_FROM || DEFAULTS.from,
      appUrl: process.env.FIXMI_APP_URL || DEFAULTS.appUrl,
      masterUrl: process.env.FIXMI_MASTER_URL || DEFAULTS.masterUrl,
      stream: process.env.FIXMI_STREAM || DEFAULTS.stream,
      writePass: process.env.FIXMI_WRITE_PASSWORD || "",
      dryRun: process.env.FIXMI_DRY_RUN === "1",
    };
    if (process.env.FIXMI_NOTIFY_OFF === "1" && !b.ping) return res.status(200).json({ sent: 0, reason: "notifications are switched off (FIXMI_NOTIFY_OFF)" });
    const r = await readMaster(cfg.masterUrl);
    if (!r || !r.ok) return res.status(502).json({ error: "could not read the master" });
    const master = await r.json();
    const prefs = prefsFrom(master);
    const stock = (master.admins || {}).stock || {};
    const items = stock.items || {}, alerts = stock.alerts || {}, settings = stock.settings || {};

    if (b.ping) return res.status(200).json({
      ok: true, tokenPresent: !!cfg.token, writePassPresent: !!cfg.writePass, from: cfg.from,
      items: Object.keys(items).length, storerooms: Object.keys(stock.locs || {}).length,
      to: (settings.to && settings.to.length) ? settings.to : overwatch(master).map(p => p.email),
      testMode: prefs.testMode, dryRun: cfg.dryRun,
    });
    if (!cfg.token) return res.status(500).json({ error: "POSTMARK_TOKEN is not set on this Vercel project" });

    /* ---- a test, to one known address ---- */
    if (b.test) {
      const to = lc(b.to);
      if (!isEmail(to) || !knownAddresses(master, prefs).has(to)) return res.status(400).json({ error: "that address is not one FixMi knows" });
      let rows = Object.entries(items).filter(([, it]) => it && it.name).map(([id, it]) => {
        const n = count(it); return { id, it, n, level: n <= 0 ? "out" : (n <= warnAt(it) ? "low" : "ok"), where: locName(master, it.loc) };
      }).filter(x => x.level !== "ok").slice(0, 5);
      if (!rows.length) rows = [{ id: "sample", it: { name: "Faceplate, single gang (sample)", pack: 10, price: 4.5, per: "pack", warn: 10 }, n: 8, level: "low", where: "Sample storeroom" }];
      const built = body({ master, rows, ctx: { actorName: b.actorName || "" }, appUrl: cfg.appUrl, test: true, person: to });
      const s = await sendBatch(cfg, [{ From: cfg.from, To: to, Subject: built.subject, HtmlBody: built.html, TextBody: built.text, MessageStream: cfg.stream, Tag: "stock-test", TrackOpens: false, TrackLinks: "None" }]);
      return res.status(200).json({ ok: s.ok, sent: s.sent, to: [to], failed: s.failed, testMode: prefs.testMode });
    }

    /* ---- the real thing ---- */
    if (!prefs.on) return res.status(200).json({ sent: 0, reason: "email is switched off in Settings → Email" });
    const ids = (Array.isArray(b.items) ? b.items : []).map(String).filter(id => /^[A-Za-z0-9_-]{1,64}$/.test(id)).slice(0, 60);
    const now = Date.now(), rows = [], skipped = [];
    for (const id of [...new Set(ids)]) {
      const it = items[id];
      if (!it || !it.name) { skipped.push({ id, why: "no such item" }); continue; }
      const n = count(it), w = warnAt(it);
      const level = n <= 0 ? "out" : (n <= w ? "low" : null);
      if (!level) { skipped.push({ id, why: "not low" }); continue; }
      const a = alerts[id] || {}, raised = lastRaised(it);
      const sentAt = Number(a[level]) || 0;
      if (sentAt && sentAt >= raised) { skipped.push({ id, why: `${level} already sent` }); continue; }
      /* Already told it was OUT since the last restock? Then "low" is old news. */
      if (level === "low" && (Number(a.out) || 0) >= raised && raised) { skipped.push({ id, why: "out already sent" }); continue; }
      rows.push({ id, it, n, level, where: locName(master, it.loc) });
    }
    if (!rows.length) return res.status(200).json({ sent: 0, reason: "nothing new to report", skipped });

    /* Recipients: the list typed in FixMi (or Overwatch), plus the technicians
       the stock belongs to or who used it. Never an address from the request. */
    const techs = master.repairTechnicians || {};
    const people = new Map();
    const add = (email, name, role) => { const e = lc(email); if (isEmail(e) && !people.has(e)) people.set(e, { email: e, name: name || e, role }); };
    const list = Array.isArray(settings.to) && settings.to.length ? settings.to.map(e => ({ email: e, name: e, role: "Inventory" })) : overwatch(master);
    list.forEach(p => add(p.email, p.name, p.role));
    rows.forEach(r => { if (String(r.it.loc || "").startsWith(VAN)) { const t = techs[String(r.it.loc).slice(VAN.length)]; if (t) add(t.email, t.name, "Technician"); } });
    if (b.techId && techs[b.techId]) add(techs[b.techId].email, techs[b.techId].name, "Technician");
    let targets = [...people.values()];
    if (!targets.length) return res.status(200).json({ sent: 0, reason: "nobody to send to — add an address under Inventory → Storerooms & alerts" });

    const ctx = { shortId: String(b.shortId || "").slice(0, 40), actorName: String(b.actorName || "").slice(0, 80) };
    let messages;
    if (prefs.testMode) {
      if (!prefs.testTo.length) return res.status(200).json({ sent: 0, reason: "test mode is on but no test addresses are set" });
      const built = body({ master, rows, ctx: { ...ctx, testBanner: targets.map(p => `${p.name} <${p.email}>`).join(", ") }, appUrl: cfg.appUrl });
      messages = prefs.testTo.map(to => ({ From: cfg.from, To: to, Subject: built.subject + "  (test mode)", HtmlBody: built.html, TextBody: built.text, MessageStream: cfg.stream, Tag: "stock", TrackOpens: false, TrackLinks: "None" }));
    } else {
      const built = body({ master, rows, ctx, appUrl: cfg.appUrl });
      messages = targets.map(p => ({ From: cfg.from, To: p.email, Subject: built.subject, HtmlBody: built.html, TextBody: built.text, MessageStream: cfg.stream, Tag: "stock", TrackOpens: false, TrackLinks: "None" }));
    }
    const s = await sendBatch(cfg, messages);

    /* Remember what went, so the next finish does not send it again. */
    let recorded = false;
    if (s.sent > 0 && cfg.writePass) {
      const updates = {};
      rows.forEach(r => { updates[`admins/stock/alerts/${r.id}/${r.level}`] = now; });
      const w = await fetch(cfg.masterUrl, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: cfg.writePass, updates }) }).catch(() => null);
      recorded = !!(w && w.ok);
    }
    return res.status(200).json({
      ok: s.ok, sent: s.sent, failed: s.failed, recorded,
      to: prefs.testMode ? prefs.testTo : targets.map(p => p.email), testMode: prefs.testMode,
      items: rows.map(r => ({ id: r.id, name: r.it.name, level: r.level, left: r.n })), skipped,
      ...(cfg.writePass ? {} : { warning: "FIXMI_WRITE_PASSWORD is not set, so the same alert may be sent again" }),
    });
  } catch (e) {
    return res.status(500).json({ error: e.message || String(e) });
  }
};
// exported for tests
module.exports._t = { count, warnAt, lastRaised, qtyText };
