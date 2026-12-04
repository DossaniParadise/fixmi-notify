/**
 * The clock for the technician completion report.
 *
 * Vercel calls this every 15 minutes (vercel.json; the project is on Vercel
 * Pro, so calls arrive on the minute). The day and time it goes out are chosen
 * in FixMi → Settings → Email and read from the saved settings each call, in
 * Central time, so daylight saving needs no attention. The report always covers
 * the last complete Sunday-to-Saturday week.
 *
 * It is its own file rather than a branch inside weekly.js on purpose: that
 * one runs the reminders and the summaries, and nothing here should be able to
 * disturb it.
 *
 * It does nothing unless the report is switched on in Settings → Email. WHO
 * gets each technician's report is read from the saved settings by notify.js
 * at send time — this file never handles an address.
 *
 * Once a week, never twice: the day it went out is kept in
 * admins/completionReportState, and before sending it takes a lock and reads
 * the master back to check the lock is its own. Every call leaves a short note
 * in admins/cronRuns/completion for FixMi's Settings to show.
 */

const DEFAULTS = { masterUrl: "https://alignment-api-khaki.vercel.app/api/dpm-alignment" };
const STATE_NODE = "admins/completionReportState";
const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

function centralNow() {
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago", weekday: "long", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date());
  const get = t => (f.find(p => p.type === t) || {}).value || "";
  return { ymd: `${get("year")}-${get("month")}-${get("day")}`, day: String(get("weekday")).toLowerCase(),
    min: (Number(get("hour")) % 24) * 60 + Number(get("minute")), hm: `${get("hour")}:${get("minute")}` };
}
function minutesOf(t, dflt) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || "").trim());
  if (!m) return dflt;
  const h = Number(m[1]), mi = Number(m[2]);
  return (h >= 0 && h < 24 && mi >= 0 && mi < 60) ? h * 60 + mi : dflt;
}
function fmtTime(min) {
  const h = Math.floor(min / 60), m = min % 60;
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")}${h < 12 ? "am" : "pm"}`;
}
async function readFresh(url) {
  const opts = { headers: { accept: "application/json", "cache-control": "no-cache" }, cache: "no-store" };
  const r = await fetch(url + (url.includes("?") ? "&" : "?") + "_fresh=" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), opts).catch(() => null);
  if (!r || !r.ok) throw new Error(`could not read the master (HTTP ${r ? r.status : "no answer"})`);
  return r.json();
}
async function write(masterUrl, writePass, updates) {
  if (!writePass) return false;
  const r = await fetch(masterUrl, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: writePass, updates }) }).catch(() => null);
  return !!(r && r.ok);
}

module.exports = async (req, res) => {
  const masterUrl = process.env.FIXMI_MASTER_URL || DEFAULTS.masterUrl;
  const writePass = process.env.FIXMI_WRITE_PASSWORD || "";
  let prevNote = null;
  const note = async (rec) => {
    const same = prevNote && prevNote.result === "skipped" && rec.result === "skipped"
      && prevNote.reason === rec.reason && Date.now() - (Number(prevNote.at) || 0) < 55 * 60000;
    if (same) return;
    await write(masterUrl, writePass, { "admins/cronRuns/completion": { at: Date.now(), ...rec } }).catch(() => {});
  };
  try {
    // Who may call: see weekly.js. Vercel's own calls carry "vercel-cron/1.0".
    const secret = process.env.FIXMI_SHARED_SECRET || "";
    const cronSecret = process.env.CRON_SECRET || "";
    const auth = String(req.headers.authorization || "");
    const ua = String(req.headers["user-agent"] || "");
    const key = String((req.query || {}).key || "");
    const fromCron = cronSecret ? auth === `Bearer ${cronSecret}` : /^vercel-cron\//i.test(ua);
    if (!fromCron && (!secret || key !== secret)) return res.status(401).json({ error: "bad or missing ?key=" });
    const via = fromCron ? "scheduler" : "by hand";
    const force = String((req.query || {}).force || "") === "1";

    const master = await readFresh(masterUrl);
    const admins = master.admins || {};
    prevNote = (admins.cronRuns || {}).completion || null;
    const comp = ((admins.notifyPrefs || {}).completion) || {};
    const state = admins.completionReportState || {};
    const now = centralNow();
    const want = DAYS.includes(String(comp.day || "").toLowerCase()) ? String(comp.day).toLowerCase() : "monday";
    const at = minutesOf(comp.time, 4 * 60);
    const base = { via, ymd: now.ymd, day: now.day, time: now.hm };

    if (!force) {
      let why = null;
      if (!comp.on) why = "the technician completion report is switched off in Settings → Email";
      else if (now.day !== want) why = `the report goes out on ${want[0].toUpperCase() + want.slice(1)} at ${fmtTime(at)}; today is ${now.day}`;
      else if (now.min < at) why = `the report goes out today at ${fmtTime(at)}`;
      else if (state.lastSentYmd === now.ymd || state.sendingYmd === now.ymd) why = "this week's reports already went out today";
      if (why) { await note({ ...base, result: "skipped", reason: why }); return res.status(200).json({ skipped: true, reason: why }); }

      // The lock: claim the day, read it back, and only go on if it is ours.
      if (writePass) {
        /* Fresh first: another call may have claimed or sent it since this
           call's own read a moment ago. */
        const fresh = await readFresh(masterUrl).catch(() => null);
        const fs = fresh ? (((fresh.admins || {}).completionReportState) || {}) : {};
        if (fs.lastSentYmd === now.ymd || (fs.sendingYmd === now.ymd && fs.token)) {
          await note({ ...base, result: "skipped", reason: "this week's reports already went out today" });
          return res.status(200).json({ skipped: true, reason: "already sent or being sent" });
        }
        const token = Math.random().toString(36).slice(2) + Date.now().toString(36);
        await write(masterUrl, writePass, { [`${STATE_NODE}/sendingYmd`]: now.ymd, [`${STATE_NODE}/token`]: token });
        const back = await readFresh(masterUrl).catch(() => null);
        const got = back && (((back.admins || {}).completionReportState) || {});
        if (back && got.token !== token) {
          await note({ ...base, result: "skipped", reason: "another call is sending this week's reports right now" });
          return res.status(200).json({ skipped: true, reason: "another call is already sending" });
        }
      }
    }

    const notify = require("./notify.js");
    let out = null;
    await notify({ method: "POST", query: {}, headers: { host: req.headers.host },
        body: { secret, event: "completion", mode: "run", _master: master } },
      { status() { return this; }, setHeader() {}, json(o) { out = o; return this; }, end() { return this; } });

    if (writePass && !force) {
      if (out && out.sent) {
        await write(masterUrl, writePass, { [STATE_NODE]: { lastSentYmd: now.ymd, lastSentAt: Date.now(), sent: out.sent, reports: out.reports || 0 } });
      } else {
        // Nothing went out: free the day so the next call can try again.
        await write(masterUrl, writePass, { [`${STATE_NODE}/sendingYmd`]: null });
      }
    }

    console.log("[fixmi-completion]", now.ymd, now.hm, JSON.stringify({ sent: out && out.sent, reports: out && out.reports, reason: out && out.reason }));
    await note({ ...base, result: "ran", sent: Number(out && out.sent) || 0, reason: String((out && (out.reason || out.error)) || "").slice(0, 300) });
    return res.status(200).json({ ran: true, on: now.ymd, at: now.hm, ...(out || {}) });
  } catch (e) {
    console.error("[fixmi-completion] crashed", e);
    await note({ result: "error", reason: String((e && e.message) || e).slice(0, 300) }).catch(() => {});
    return res.status(500).json({ error: String((e && e.message) || e) });
  }
};
module.exports._t = { centralNow, minutesOf, fmtTime };
