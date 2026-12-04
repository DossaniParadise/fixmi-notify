/**
 * The weekly clock — reminders every morning, the weekly summaries on the day
 * and at the time chosen in FixMi → Settings → Email.
 *
 * Vercel calls this every 15 minutes (vercel.json). The project is on Vercel
 * Pro, where scheduled calls arrive on the minute. Each call reads the day and
 * time from the saved settings, in Central time (so daylight saving is taken
 * care of here, not in the schedule), and does only what has come due:
 *
 *   • reminders — once a day, at the first call after 4:00am Central;
 *   • the Monday-page roundup — once, on the day after summary day, at the
 *     summary time;
 *   • the summaries — once, on summary day, at the first call at or after the
 *     chosen time. A call that is missed (Vercel hiccup, deploy in progress) is
 *     made up by the next one, 15 minutes later, the same day.
 *
 * "Once" is enforced twice over: the day each thing last went out is kept in
 * admins/cronState/weekly (a node FixMi's Settings never rewrites, so a Save
 * there can't undo it), and before sending it takes a lock and reads the master
 * back to check the lock is its own — two calls landing together send one set.
 *
 * Every call leaves a short note in admins/cronRuns/weekly, which FixMi's
 * Settings shows, so a scheduler that has stopped is visible instead of silent.
 */

const DEFAULTS = { masterUrl: "https://alignment-api-khaki.vercel.app/api/dpm-alignment" };
const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const REMINDER_MIN = 4 * 60;          // reminders: first call after 4:00am Central

function centralNow() {
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago", weekday: "long", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date());
  const get = t => (f.find(p => p.type === t) || {}).value || "";
  return { ymd: `${get("year")}-${get("month")}-${get("day")}`, day: String(get("weekday")).toLowerCase(),
    min: (Number(get("hour")) % 24) * 60 + Number(get("minute")), hm: `${get("hour")}:${get("minute")}` };
}
/* "07:30" → 450. Anything unreadable falls back to 4:00am, the old fixed time. */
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
/* Past the CDN, every time: these reads decide whether to send. */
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
/* Take the lock for one job on one day, and make sure it is really ours. Read
   the master fresh first: a lock less than 10 minutes old, or the job already
   marked done today, means someone else has it. Then write a random token and
   read it back — only the call whose token is there goes on. */
async function claim(masterUrl, writePass, job, ymd, doneKey) {
  if (!writePass) return true;                    // no way to lock; the sent-day check still stands
  const fresh = await readFresh(masterUrl).catch(() => null);
  const st = fresh ? (((fresh.admins || {}).cronState || {}).weekly || {}) : {};
  if (doneKey && st[doneKey] === ymd) return false;
  const held = (st.locks || {})[job];
  if (held && held.ymd === ymd && Date.now() - (Number(held.at) || 0) < 10 * 60000) return false;
  const token = Math.random().toString(36).slice(2) + Date.now().toString(36);
  await write(masterUrl, writePass, { [`admins/cronState/weekly/locks/${job}`]: { token, ymd, at: Date.now() } });
  const back = await readFresh(masterUrl).catch(() => null);
  const got = back && (((((back.admins || {}).cronState || {}).weekly || {}).locks || {})[job] || {});
  return !back || got.token === token;            // could not read back: go ahead rather than never send
}

module.exports = async (req, res) => {
  const masterUrl = process.env.FIXMI_MASTER_URL || DEFAULTS.masterUrl;
  const writePass = process.env.FIXMI_WRITE_PASSWORD || "";
  let prevNote = null;
  /* One short note per call. A call that only "checked, nothing due" is noted
     at most once an hour, so this is not four writes an hour for nothing. */
  const note = async (rec) => {
    const same = prevNote && prevNote.result === "skipped" && rec.result === "skipped"
      && prevNote.reason === rec.reason && Date.now() - (Number(prevNote.at) || 0) < 55 * 60000;
    if (same) return;
    await write(masterUrl, writePass, { "admins/cronRuns/weekly": { at: Date.now(), ...rec } }).catch(() => {});
  };
  try {
    /* Who may call. Vercel's scheduler sends CRON_SECRET when the project has
       one; this project does not, and Vercel marks its own calls with the user
       agent "vercel-cron/1.0", so that is accepted instead. A person calling it
       by hand uses ?key=. Whoever calls, nothing goes out twice. */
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
    prevNote = (admins.cronRuns || {}).weekly || null;
    const prefs = admins.notifyPrefs || {};
    const wk = prefs.weekly || {};
    const state = (admins.cronState || {}).weekly || {};
    const now = centralNow();
    const want = DAYS.includes(String(wk.day || "").toLowerCase()) ? String(wk.day).toLowerCase() : "monday";
    const at = minutesOf(wk.time, 4 * 60);
    const base = { via, ymd: now.ymd, day: now.day, time: now.hm };

    const notify = require("./notify.js");
    const callNotify = async (body) => {
      let out = null;
      await notify({ method: "POST", query: {}, headers: { host: req.headers.host }, body: { secret, ...body } },
        { status() { return this; }, setHeader() {}, json(o) { out = o; return this; }, end() { return this; } });
      return out;
    };
    const did = [];

    /* ---- reminders: every day, once, after 4am --------------------------- */
    let reminders = null;
    if (now.min >= REMINDER_MIN && state.remindersYmd !== now.ymd) {
      try {
        if (await claim(masterUrl, writePass, "reminders", now.ymd, "remindersYmd")) {
          reminders = await callNotify({ event: "reminders", _master: master });
          await write(masterUrl, writePass, { "admins/cronState/weekly/remindersYmd": now.ymd });
          did.push(`reminders: ${(reminders && reminders.sent) || 0} sent`);
          console.log("[fixmi-weekly] reminders", JSON.stringify({ due: ((reminders || {}).due || []).length, sent: (reminders || {}).sent }));
        }
      } catch (e) { console.error("[fixmi-weekly] reminder pass failed", e && e.message); did.push("reminders failed: " + ((e && e.message) || e)); }
    }

    /* ---- the roundup of yesterday's Monday-page answers ------------------ */
    let roundup = null;
    const dayAfter = DAYS[(DAYS.indexOf(want) + 1) % 7];
    if (wk.on && now.day === dayAfter && now.min >= at && state.roundupYmd !== now.ymd && wk.lastRoundupYmd !== now.ymd) {
      try {
        if (await claim(masterUrl, writePass, "roundup", now.ymd, "roundupYmd")) {
          roundup = await callNotify({ event: "mondayRoundup", _master: master, since: Date.now() - 30 * 3600000 });
          await write(masterUrl, writePass, { "admins/cronState/weekly/roundupYmd": now.ymd });
          did.push(`roundup: ${(roundup && roundup.sent) || 0} sent`);
        }
      } catch (e) { console.error("[fixmi-weekly] roundup failed", e && e.message); }
    }

    /* ---- the weekly summaries -------------------------------------------- */
    const sentToday = state.summaryYmd === now.ymd || wk.lastSentYmd === now.ymd;
    let why = null;
    if (!force) {
      if (!wk.on) why = "weekly summaries are switched off in Settings → Email";
      else if (now.day !== want) why = `summaries go out on ${want[0].toUpperCase() + want.slice(1)} at ${fmtTime(at)}; today is ${now.day}`;
      else if (now.min < at) why = `summaries go out today at ${fmtTime(at)}`;
      else if (sentToday) why = `this week's summaries already went out today`;
    }
    if (why) {
      const body = { skipped: true, reason: why, did };
      await note({ ...base, result: did.length ? "ran" : "skipped", reason: [why, ...did].join("; ") });
      return res.status(200).json(body);
    }
    if (!force && !(await claim(masterUrl, writePass, "summary", now.ymd, "summaryYmd"))) {
      await note({ ...base, result: "skipped", reason: "another call is sending this week's summaries right now" });
      return res.status(200).json({ skipped: true, reason: "another call is already sending" });
    }
    // Record the day BEFORE sending: a half-sent run is far better than a doubled one.
    if (!force) await write(masterUrl, writePass, { "admins/cronState/weekly/summaryYmd": now.ymd });

    const kinds = Array.isArray(wk.kinds) && wk.kinds.length ? wk.kinds : ["gm", "dm", "do", "vp"];
    const out = await callNotify({ event: "summary", mode: "run", kinds, _master: master });

    /* Nothing at all went out (Postmark down, say): give the day back, so the
       next call, 15 minutes on, tries again. */
    if (!force && out && !(Number(out.sent) > 0) && Array.isArray(out.failed) && out.failed.length)
      await write(masterUrl, writePass, { "admins/cronState/weekly/summaryYmd": null });

    let receipt = null;
    try {
      receipt = await callNotify({
        event: "digest", _master: master,
        summaries: (out && out.manifest) || [],
        reminders: (reminders && reminders.due) || [],
        testMode: !!(out && out.testMode),
        when: `${now.day[0].toUpperCase()}${now.day.slice(1)} ${now.ymd}`,
      });
    } catch (e) { console.error("[fixmi-weekly] the send worked, the receipt did not", e && e.message); }

    // Shown in Settings as "Last sent". Written field by field so it cannot
    // overwrite anything else in the settings record.
    if (!force) await write(masterUrl, writePass, {
      "admins/notifyPrefs/weekly/lastSentYmd": now.ymd, "admins/notifyPrefs/weekly/lastSentAt": Date.now() });

    console.log("[fixmi-weekly]", now.ymd, now.hm, JSON.stringify(out));
    await note({ ...base, result: "ran", sent: Number(out && out.sent) || 0,
      reason: [(out && out.reason) || `weekly summaries sent`, ...did].join("; ").slice(0, 300) });
    return res.status(200).json({ ran: true, on: now.ymd, at: now.hm, kinds, did, ...(out || {}),
      receipt: receipt ? { sent: receipt.sent || 0, to: receipt.to || [], reason: receipt.reason } : null });
  } catch (e) {
    console.error("[fixmi-weekly] crashed", e);
    await note({ result: "error", reason: String((e && e.message) || e).slice(0, 300) }).catch(() => {});
    return res.status(500).json({ error: String((e && e.message) || e) });
  }
};
module.exports._t = { centralNow, minutesOf, fmtTime };
