/**
 * FixMi — low / out-of-stock emails for technician inventory (Van + Storage).
 *
 * POST /api/stock   (called by FixMi in the browser)
 *   { secret, items:[itemId…], techId?, ticketId?, shortId?, actorName? }
 *       Look at these items and email about any that are low or out.
 *   { secret, summary:true, techId, actorName, changes:[…] }
 *       A technician's visit to Inventory: one email listing what they
 *       restocked, recounted, added, edited or removed, to the addresses typed
 *       in FixMi (or Overwatch). Each change is checked against the master.
 *   Every alert says where else the same item is on hand (see groupIndex),
 *   so nobody buys what is already on a storeroom shelf.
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

/* ---- the same item in more than one place ----
   Mirrors stockGroupIndex() in FixMi: a shared link key (sku) makes two items
   the same; with no key, names that match once capitals, spaces and
   punctuation are ignored do; "solo_<id>" keeps an item on its own. */
const norm = s => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
const solo = s => String(s || "").startsWith("solo_");
function groupIndex(items) {
  const list = Object.entries(items || {}).filter(([, it]) => it && it.name && !it.gone).map(([id, it]) => ({ ...it, id }));
  const nameSku = {};
  list.forEach(it => { if (it.sku && !solo(it.sku)) { const n = norm(it.name); if (n && !nameSku[n]) nameSku[n] = it.sku; } });
  const keyOf = {}, byKey = {};
  list.forEach(it => {
    const n = norm(it.name);
    const k = it.sku ? (solo(it.sku) ? "x:" + it.id : "s:" + it.sku) : (nameSku[n] ? "s:" + nameSku[n] : (n ? "n:" + n : "x:" + it.id));
    keyOf[it.id] = k; (byKey[k] = byKey[k] || []).push(it);
  });
  return { keyOf, byKey };
}
/* The same item elsewhere, with some on hand: storerooms always; a van only
   when it belongs to someone this email is going to. */
function alsoFor(master, gi, id, it, vanOk) {
  return (gi.byKey[gi.keyOf[id]] || [])
    .filter(o => o.id !== id && o.loc !== it.loc && count(o) > 0 && (!String(o.loc || "").startsWith(VAN) || vanOk.has(o.loc)))
    .map(o => ({ where: locName(master, o.loc), n: count(o) }))
    .sort((a, b) => b.n - a.n);
}
const alsoText = also => also.map(a => `${a.n} in ${a.where}`).join(", ");
const alsoTotal = also => also.reduce((s, a) => s + a.n, 0);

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
  const covered = rows.filter(r => r.also && r.also.length).length;
  const subject = test ? "FixMi stock alert — test"
    : rows.length === 1
      ? `FixMi stock: ${rows[0].it.name} ${rows[0].level === "out" ? "is OUT" : "is running low"} — ${rows[0].where}${covered ? ` (${alsoTotal(rows[0].also)} more in ${rows[0].also.length === 1 ? rows[0].also[0].where : "other places"})` : ""}`
      : `FixMi stock: ${[out ? `${out} out` : "", low ? `${low} running low` : ""].filter(Boolean).join(", ")}${covered ? ` — ${covered === rows.length ? "all" : covered} on hand elsewhere` : ""}`;
  const moreLine = r => {
    if (!r.also || !r.also.length) return "";
    const tot = alsoTotal(r.also);
    return `<div style="font-size:13px;color:#047857;margin-top:4px"><b>${tot > warnAt(r.it) ? "No need to buy" : "More on hand"}</b> — ${esc(alsoText(r.also))}.</div>`;
  };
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
        ${moreLine(r)}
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
    <div style="font-size:18px;font-weight:800;color:#111827">${rows.length === 1 ? (rows[0].level === "out" ? "Out of stock" : "Running low") + (covered ? " here — more elsewhere" : "") : (covered === rows.length ? "Running low — more on hand elsewhere" : "Stock to buy")}</div>
    ${used ? `<div style="font-size:13px;color:#6b7280;margin-top:4px">${used}</div>` : ""}
  </td></tr>
  <tr><td style="padding:4px 24px 8px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows.map(line).join("")}</table></td></tr>
  <tr><td style="padding:8px 24px 22px"><a href="${esc(appUrl)}" style="display:inline-block;background:#1d76bb;color:#fff;text-decoration:none;font-weight:700;font-size:14px;padding:10px 16px;border-radius:9px">Open inventory in FixMi</a>
    <div style="font-size:12px;color:#9ca3af;margin-top:10px">You get one email when an item reaches its warn level and one when it runs out. After it is restocked, the next drop sends again.</div></td></tr>
  <tr><td style="background:#f9fafb;border-top:1px solid #e5e7eb;padding:14px 24px;font-size:12px;color:#9ca3af">Dossani Paradise · Repair &amp; Maintenance</td></tr>
</table></td></tr></table></body></html>`;
  const text = [
    test ? "TEST — this is what a stock alert looks like." : "",
    rows.map(r => `${r.level === "out" ? "OUT " : "LOW "} ${r.it.name} — ${r.where} — ${r.n <= 0 ? "none left" : r.n + " left (" + qtyText(r.it, r.n) + ")"}${priceText(r.it) ? " — " + priceText(r.it) : ""}${r.also && r.also.length ? "\n      " + (alsoTotal(r.also) > warnAt(r.it) ? "No need to buy" : "More on hand") + ": " + alsoText(r.also) : ""}`).join("\n"),
    "", used.replace(/<[^>]+>/g, ""), "", appUrl,
  ].filter(s => s !== null).join("\n");
  return { subject, html, text };
}

/* ---- a technician's update summary ---- */
function summaryRows(master, changes) {
  const stock = (master.admins || {}).stock || {}, items = stock.items || {};
  const rows = [], dropped = [];
  for (const ch of changes) {
    if (!ch || typeof ch !== "object") continue;
    const id = String(ch.item || ""); if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) { dropped.push({ ch, why: "bad id" }); continue; }
    const it = items[id];
    if (ch.kind === "remove") {
      if (it) { dropped.push({ id, why: "still there" }); continue; }
      rows.push({ loc: String(ch.loc || ""), name: String(ch.name || "An item").slice(0, 120), what: `Removed from the list${Number(ch.left) > 0 ? ` (the count said ${Number(ch.left)})` : ""}`, now: "—", it: null });
      continue;
    }
    if (!it) { dropped.push({ id, why: "no such item" }); continue; }
    const n = count(it), now = `${Math.max(0, n)}${pack(it) > 1 && n >= pack(it) ? ` (${qtyText(it, n)})` : ""}`;
    if (ch.kind === "restock" || ch.kind === "count" || ch.kind === "new") {
      const m = (it.moves || {})[String(ch.mid || "")];
      if (!m) { dropped.push({ id, why: "change not found" }); continue; }
      const d = Number(m.d) || 0;
      const what = ch.kind === "restock" ? `Restocked +${d}`
        : ch.kind === "new" ? `Added to the list, starting at ${d}`
        : `Count corrected ${d > 0 ? "+" : ""}${d}`;
      rows.push({ loc: it.loc, name: it.name, what: what + (m.n ? ` — “${String(m.n).slice(0, 140)}”` : ""), now, it, n });
    } else if (ch.kind === "move") {
      /* Both halves have to be there: out of one place, into the other. */
      const fid = String(ch.from || ""), src = /^[A-Za-z0-9_-]{1,64}$/.test(fid) ? items[fid] : null;
      const m = (it.moves || {})[String(ch.mid || "")], fm = src && (src.moves || {})[String(ch.mid || "")];
      if (!m || !fm || !(Number(m.d) > 0) || !(Number(fm.d) < 0)) { dropped.push({ id, why: "move not found" }); continue; }
      const q = Number(m.d), note = m.n ? ` — “${String(m.n).slice(0, 140)}”` : "";
      rows.push({ loc: it.loc, name: it.name, what: `Moved in +${q} from ${locName(master, src.loc)}${ch.created ? " (new here)" : ""}${note}`, now, it, n });
      const sn = count(src);
      rows.push({ loc: src.loc, name: src.name, what: `Moved out −${q} to ${locName(master, it.loc)}${note}`, now: `${Math.max(0, sn)}${pack(src) > 1 && sn >= pack(src) ? ` (${qtyText(src, sn)})` : ""}`, it: src, n: sn });
    } else if (ch.kind === "edit") {
      const what = (Array.isArray(ch.what) ? ch.what : []).map(x => String(x).slice(0, 120)).slice(0, 6);
      if (!what.length) continue;
      rows.push({ loc: it.loc, name: it.name, what: "Changed: " + what.join("; "), now, it, n });
    }
  }
  return { rows, dropped };
}
function summaryBody({ master, techName, rows, appUrl, banner }) {
  const stock = (master.admins || {}).stock || {}, items = stock.items || {};
  const locs = [...new Set(rows.map(r => r.loc))];
  const where = locs.map(l => locName(master, l)).join(", ");
  /* What is low or out in the places they touched — split into what has to be
     bought and what can come from another place. The summary goes to
     Overwatch, so every van counts. */
  const gi = groupIndex(items), allVans = new Set(Object.values(items).map(it => it && it.loc).filter(l => String(l || "").startsWith(VAN)));
  const low = Object.entries(items).filter(([, it]) => it && it.name && locs.includes(it.loc)).map(([id, it]) => {
    const n = count(it); return { it, n, level: n <= 0 ? "out" : (n <= warnAt(it) ? "low" : null), also: alsoFor(master, gi, id, it, allVans) };
  }).filter(x => x.level).sort((a, b) => (a.level === "out" ? 0 : 1) - (b.level === "out" ? 0 : 1) || String(a.it.name).localeCompare(String(b.it.name)));
  const need = low.filter(x => !x.also.length), cover = low.filter(x => x.also.length);
  const subject = `FixMi inventory update — ${techName}: ${rows.length} change${rows.length === 1 ? "" : "s"} (${where})`;
  const block = l => {
    const rs = rows.filter(r => r.loc === l);
    return `<tr><td colspan="3" style="padding:14px 0 4px;font-size:12px;font-weight:700;letter-spacing:.05em;text-transform:uppercase;color:#6b7280">${esc(locName(master, l))}</td></tr>` +
      rs.map(r => `<tr><td style="padding:7px 10px 7px 0;border-bottom:1px solid #eef0f3;font-size:14px;font-weight:600;color:#111827;vertical-align:top">${esc(r.name)}</td>
        <td style="padding:7px 10px 7px 0;border-bottom:1px solid #eef0f3;font-size:13px;color:#374151;vertical-align:top">${esc(r.what)}</td>
        <td style="padding:7px 0;border-bottom:1px solid #eef0f3;font-size:13px;color:#111827;text-align:right;white-space:nowrap;vertical-align:top">${esc(r.now)}</td></tr>`).join("");
  };
  const lowLine = x => `<div style="font-size:13px;color:#374151;margin-top:5px"><b style="color:${x.level === "out" ? "#991b1b" : "#9a3412"}">${x.level === "out" ? "OUT" : "LOW"}</b> &nbsp;${esc(x.it.name)} — ${esc(locName(master, x.it.loc))} · ${x.n <= 0 ? "none left" : esc(x.n + " left")}${x.also.length ? ` · <span style="color:#047857">${esc(alsoText(x.also))}</span>` : (priceText(x.it) ? " · " + esc(priceText(x.it)) : "")}</div>`;
  const needHtml = (need.length ? `<tr><td style="padding:6px 24px 4px"><div style="font-size:14px;font-weight:800;color:#111827;margin-top:8px">Needs buying there now</div>
      ${need.map(lowLine).join("")}</td></tr>` : "") +
    (cover.length ? `<tr><td style="padding:6px 24px 4px"><div style="font-size:14px;font-weight:800;color:#111827;margin-top:8px">Low there, but on hand elsewhere</div>
      ${cover.map(lowLine).join("")}</td></tr>` : "");
  const html = `<!doctype html><html><body style="margin:0;background:#f3f4f6;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f6;padding:24px 0"><tr><td align="center">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#fff;border-radius:12px;overflow:hidden;border:1px solid #e5e7eb">
  <tr><td style="background:#1d76bb;padding:14px 24px;color:#fff;font-size:13px;font-weight:700;letter-spacing:.06em;text-transform:uppercase">FixMi &nbsp;·&nbsp; Inventory update</td></tr>
  ${banner ? `<tr><td style="background:#fffbeb;border-bottom:1px solid #fde68a;padding:11px 24px;font-size:12.5px;color:#92400e">${banner}</td></tr>` : ""}
  <tr><td style="padding:20px 24px 0"><div style="font-size:18px;font-weight:800;color:#111827">${esc(techName)} updated ${esc(where)}</div>
    <div style="font-size:13px;color:#6b7280;margin-top:4px">${rows.length} change${rows.length === 1 ? "" : "s"}. The right-hand column is the count now.</div></td></tr>
  <tr><td style="padding:0 24px 8px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${locs.map(block).join("")}</table></td></tr>
  ${needHtml}
  <tr><td style="padding:14px 24px 22px"><a href="${esc(appUrl)}" style="display:inline-block;background:#1d76bb;color:#fff;text-decoration:none;font-weight:700;font-size:14px;padding:10px 16px;border-radius:9px">Open inventory in FixMi</a></td></tr>
  <tr><td style="background:#f9fafb;border-top:1px solid #e5e7eb;padding:14px 24px;font-size:12px;color:#9ca3af">Dossani Paradise · Repair &amp; Maintenance · switch these off under Inventory → Storerooms &amp; alerts</td></tr>
</table></td></tr></table></body></html>`;
  const text = [`${techName} updated ${where}`, "",
    ...locs.flatMap(l => [locName(master, l).toUpperCase(), ...rows.filter(r => r.loc === l).map(r => `  ${r.name} — ${r.what} — now ${r.now}`), ""]),
    ...(need.length ? ["NEEDS BUYING THERE NOW", ...need.map(x => `  ${x.level === "out" ? "OUT" : "LOW"} ${x.it.name} — ${locName(master, x.it.loc)} — ${x.n <= 0 ? "none left" : x.n + " left"}`), ""] : []),
    ...(cover.length ? ["LOW THERE, BUT ON HAND ELSEWHERE", ...cover.map(x => `  ${x.level === "out" ? "OUT" : "LOW"} ${x.it.name} — ${locName(master, x.it.loc)} — ${x.n <= 0 ? "none left" : x.n + " left"} — ${alsoText(x.also)}`), ""] : []),
    appUrl].join("\n");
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
      const gi = groupIndex(items);
      rows.forEach(r => { r.also = alsoFor(master, gi, r.id, r.it, new Set()); });
      if (!rows.length) rows = [{ id: "sample", it: { name: "Faceplate, single gang (sample)", pack: 10, price: 4.5, per: "pack", warn: 10 }, n: 8, level: "low", where: "Sample van", also: [{ where: "Sample storeroom", n: 40 }] }];
      const built = body({ master, rows, ctx: { actorName: b.actorName || "" }, appUrl: cfg.appUrl, test: true, person: to });
      const s = await sendBatch(cfg, [{ From: cfg.from, To: to, Subject: built.subject, HtmlBody: built.html, TextBody: built.text, MessageStream: cfg.stream, Tag: "stock-test", TrackOpens: false, TrackLinks: "None" }]);
      return res.status(200).json({ ok: s.ok, sent: s.sent, to: [to], failed: s.failed, testMode: prefs.testMode });
    }

    /* ---- a technician's update summary ---- */
    if (b.summary) {
      if (settings.summary === false) return res.status(200).json({ sent: 0, reason: "summaries are switched off under Inventory → Storerooms & alerts" });
      if (!prefs.on) return res.status(200).json({ sent: 0, reason: "email is switched off in Settings → Email" });
      const tech = (master.repairTechnicians || {})[String(b.techId || "")];
      if (!tech) return res.status(400).json({ error: "unknown technician" });
      const { rows, dropped } = summaryRows(master, (Array.isArray(b.changes) ? b.changes : []).slice(0, 100));
      if (!rows.length) return res.status(200).json({ sent: 0, reason: "no changes that could be confirmed", dropped });
      const list = Array.isArray(settings.to) && settings.to.length ? settings.to.map(lc).filter(isEmail) : overwatch(master).map(p => p.email);
      if (!list.length) return res.status(200).json({ sent: 0, reason: "nobody to send to — add an address under Inventory → Storerooms & alerts" });
      const techName = tech.name || "A technician";
      let messages;
      if (prefs.testMode) {
        if (!prefs.testTo.length) return res.status(200).json({ sent: 0, reason: "test mode is on but no test addresses are set" });
        const built = summaryBody({ master, techName, rows, appUrl: cfg.appUrl, banner: `<b>Test mode.</b> Live, this would have gone to ${esc(list.join(", "))}.` });
        messages = prefs.testTo.map(to => ({ From: cfg.from, To: to, Subject: built.subject + "  (test mode)", HtmlBody: built.html, TextBody: built.text, MessageStream: cfg.stream, Tag: "stock-summary", TrackOpens: false, TrackLinks: "None" }));
      } else {
        const built = summaryBody({ master, techName, rows, appUrl: cfg.appUrl });
        messages = list.map(to => ({ From: cfg.from, To: to, Subject: built.subject, HtmlBody: built.html, TextBody: built.text, MessageStream: cfg.stream, Tag: "stock-summary", TrackOpens: false, TrackLinks: "None" }));
      }
      const s = await sendBatch(cfg, messages);
      return res.status(200).json({ ok: s.ok, sent: s.sent, failed: s.failed, to: prefs.testMode ? prefs.testTo : list, testMode: prefs.testMode, changes: rows.length, dropped });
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

    /* Where else the same item is on hand. One email goes to everybody, so it
       names storerooms, and only the vans of technicians it is going to. */
    const gi = groupIndex(items);
    const vanOk = new Set(Object.entries(techs).filter(([, t]) => t && people.has(lc(t.email))).map(([id]) => VAN + id));
    rows.forEach(r => { r.also = alsoFor(master, gi, r.id, r.it, vanOk); });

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
module.exports._t = { count, warnAt, lastRaised, qtyText, groupIndex };
