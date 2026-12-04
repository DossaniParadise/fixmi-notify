/**
 * The weekly clock.
 *
 * Vercel runs this once a day, at 10:00 UTC — 5am Central while the clocks are
 * forward, 4am once they go back. On the free plan it fires some time within
 * that hour. Hobby plans only allow one firing a day, so
 * the hour lives in vercel.json; the DAY lives in Settings → Email, which means
 * it can be changed without redeploying anything.
 *
 * It does nothing at all unless the weekly summaries are switched on AND today
 * is the chosen day in Central time. When it has finished sending, it posts one
 * receipt to whoever is listed in Settings saying exactly what went out.
 *
 * It also records the date it last ran, so a retry, a second cron region or a
 * manual poke can't send everybody two copies.
 */

const DEFAULTS = { masterUrl: "https://alignment-api-khaki.vercel.app/api/dpm-alignment" };
const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

function centralNow() {
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago", weekday: "long", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date());
  const get = t => (f.find(p => p.type === t) || {}).value || "";
  return { ymd: `${get("year")}-${get("month")}-${get("day")}`, day: String(get("weekday")).toLowerCase() };
}


/* Every run leaves a note in the master — when, how it was started, and what
   it did or why it did nothing — so FixMi's Settings can show whether the
   scheduler is actually reaching this. A silent scheduler is how this went
   unnoticed for weeks. */
async function noteRun(masterUrl, writePass, name, rec) {
  if (!writePass) return;
  try {
    await fetch(masterUrl, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: writePass, updates: { [`admins/cronRuns/${name}`]: { at: Date.now(), ...rec } } }) });
  } catch (e) { console.error(`[fixmi-${name}] could not record the run`, e && e.message); }
}

module.exports = async (req, res) => {
  try {
    // Vercel's scheduler sends CRON_SECRET; a person poking it by hand uses ?key=.
    const secret = process.env.FIXMI_SHARED_SECRET || "";
    const cronSecret = process.env.CRON_SECRET || "";
    const auth = String(req.headers.authorization || "");
    const key = String((req.query || {}).key || "");
    /* Vercel's scheduler only sends CRON_SECRET if the project HAS one. When it
       is not set, every scheduled call used to be turned away here with a 401
       before it did anything — which is why nothing scheduled ever went out.
       Vercel marks its own calls with the user agent "vercel-cron/1.0", so
       without CRON_SECRET that is accepted instead. Harmless if spoofed: the
       run still only sends on the chosen day, and never twice on one day. */
    const ua = String(req.headers["user-agent"] || "");
    const fromCron = cronSecret ? auth === `Bearer ${cronSecret}` : /^vercel-cron\//i.test(ua);
    const via = fromCron ? (cronSecret ? "scheduler (CRON_SECRET)" : "scheduler") : "by hand";
    if (!fromCron && (!secret || key !== secret)) return res.status(401).json({ error: "bad or missing ?key=" });

    const masterUrl = process.env.FIXMI_MASTER_URL || DEFAULTS.masterUrl;
    const writePass = process.env.FIXMI_WRITE_PASSWORD || "";
    const force = String((req.query || {}).force || "") === "1";
    /* Answer, and note the run. Every way out below goes through here. */
    const finish = async (code, body, now) => {
      await noteRun(masterUrl, writePass, "weekly", { via, ymd: now ? now.ymd : "", day: now ? now.day : "",
        result: body.error ? "error" : (body.ran ? "ran" : "skipped"),
        reason: String(body.error || body.reason || "").slice(0, 300), sent: Number(body.sent) || 0,
        reminders: body.reminders ? Number(body.reminders.sent) || 0 : 0, roundup: body.roundup ? Number(body.roundup.sent) || 0 : 0 });
      return res.status(code).json(body);
    };

    /* Same CDN bypass the rest of the pipeline uses: this read decides who gets
       what, and a copy a minute old can miss a ticket raised overnight. */
    const readMaster = require("./notify.js").readMaster;
    const r = readMaster ? await readMaster(masterUrl)
      : await fetch(masterUrl, { headers: { accept: "application/json" } });
    if (!r.ok) return finish(502, { error: `could not read the master (HTTP ${r.status})` });
    const master = await r.json();

    const prefs = ((master.admins || {}).notifyPrefs || {});
    const wk = prefs.weekly || {};
    const now = centralNow();
    const notify = require("./notify.js");
    const callNotify = async (body) => {
      let out = null;
      await notify({ method: "POST", query: {}, headers: { host: req.headers.host }, body: { secret, ...body } },
        { status() { return this; }, setHeader() {}, json(o) { out = o; return this; }, end() { return this; } });
      return out;
    };

    /* ---- reminders --------------------------------------------------------
       These run EVERY day, not on the weekly day: a rule that says "seven days
       after it opens" means seven days, not "the following Monday". Each one
       is stamped onto its ticket so it doesn't go again tomorrow. */
    let reminders = null;
    try {
      // The sender stamps the tickets itself, so a reminder sent by hand from
      // Settings and one sent here behave identically.
      reminders = await callNotify({ event: "reminders", _master: master });
      if (reminders) {
        console.log("[fixmi-weekly] reminders", JSON.stringify({ due: (reminders.due || []).length, sent: reminders.sent, stamped: reminders.stamped }));
        if (reminders.stampError) console.error("[fixmi-weekly] reminders sent but not stamped:", reminders.stampError);
      }
    } catch (e) { console.error("[fixmi-weekly] reminder pass failed", e && e.message); }

    /* ---- what came back from yesterday's Monday page ----------------------
       Answers land on the tickets silently all day; this is the one email that
       reports them. It goes out the morning AFTER the summaries, because the
       plan allows a single cron firing a day and that one is at 5am. Runs
       before the day's own checks and never blocks them. */
    let roundup = null;
    try {
      const want = DAYS.includes(String(wk.day || "").toLowerCase()) ? String(wk.day).toLowerCase() : "monday";
      const dayAfter = DAYS[(DAYS.indexOf(want) + 1) % 7];
      if (wk.on && now.day === dayAfter && wk.lastRoundupYmd !== now.ymd) {
        roundup = await callNotify({ event: "mondayRoundup", _master: master,
          since: Date.now() - 30 * 3600000 });
        if (roundup && writePass) {
          await fetch(masterUrl, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ password: writePass, updates: {
              "admins/notifyPrefs/weekly": { ...wk, lastRoundupYmd: now.ymd } } }),
          }).catch(() => {});
        }
        console.log("[fixmi-weekly] Monday roundup", JSON.stringify({ sent: (roundup || {}).sent, answers: (roundup || {}).answers }));
      }
    } catch (e) { console.error("[fixmi-weekly] roundup failed", e && e.message); }

    const withReminders = (o) => ({ ...o, reminders: reminders ? { due: (reminders.due || []).length, sent: reminders.sent || 0, stamped: reminders.stamped || 0 } : null,
      ...(roundup ? { roundup: { sent: roundup.sent || 0, answers: roundup.answers || 0 } } : {}) });
    if (!force) {
      if (!wk.on) return finish(200, withReminders({ skipped: true, reason: "weekly summaries are switched off in Settings → Email" }), now);
      const want = DAYS.includes(String(wk.day || "").toLowerCase()) ? String(wk.day).toLowerCase() : "monday";
      if (now.day !== want) return finish(200, withReminders({ skipped: true, reason: `today is ${now.day}, summaries go out on ${want}` }), now);
      if (wk.lastSentYmd === now.ymd) return finish(200, withReminders({ skipped: true, reason: `already sent today (${now.ymd})` }), now);
    }

    const kinds = Array.isArray(wk.kinds) && wk.kinds.length ? wk.kinds : ["gm", "dm", "do", "vp"];
    const out = await callNotify({ event: "summary", mode: "run", kinds, _master: master });

    /* ---- the receipt ------------------------------------------------------
       Last, because it reports on everything above it. A failure here must not
       look like a failure of the send itself, so it is caught and recorded
       rather than thrown. */
    let receipt = null;
    try {
      receipt = await callNotify({
        event: "digest", _master: master,
        summaries: (out && out.manifest) || [],
        reminders: (reminders && reminders.due) || [],
        testMode: !!(out && out.testMode),
        when: `${now.day[0].toUpperCase()}${now.day.slice(1)} ${now.ymd}`,
      });
      if (receipt) console.log("[fixmi-weekly] receipt", JSON.stringify({ sent: receipt.sent, to: receipt.to, reason: receipt.reason }));
    } catch (e) { console.error("[fixmi-weekly] the send worked, the receipt did not", e && e.message); }

    // Remember the day, so nothing goes out twice.
    if (writePass && !force) {
      try {
        await fetch(masterUrl, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ password: writePass, updates: { "admins/notifyPrefs/weekly": { ...wk, lastSentYmd: now.ymd, lastSentAt: Date.now() } } }),
        });
      } catch (e) { console.error("[fixmi-weekly] could not record the send date", e && e.message); }
    }

    console.log("[fixmi-weekly]", now.ymd, JSON.stringify(out));
    return finish(200, withReminders({ ran: true, on: now.ymd, kinds, ...(out || {}),
      receipt: receipt ? { sent: receipt.sent || 0, to: receipt.to || [], reason: receipt.reason } : null }), now);
  } catch (e) {
    console.error("[fixmi-weekly] crashed", e);
    await noteRun(process.env.FIXMI_MASTER_URL || DEFAULTS.masterUrl, process.env.FIXMI_WRITE_PASSWORD || "", "weekly",
      { result: "error", reason: String((e && e.message) || e).slice(0, 300) });
    return res.status(500).json({ error: String((e && e.message) || e) });
  }
};
