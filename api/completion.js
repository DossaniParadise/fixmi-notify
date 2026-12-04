/**
 * The Monday-morning clock for the technician completion report.
 *
 * Vercel runs this once a week, at 10:00 UTC on Monday — 4am Central while the
 * clocks are back (winter), 5am once they go forward (summer), alongside the
 * weekly summaries. Hobby plans fire a cron "some time within the hour", so
 * expect it between the hour and the hour after. The report still covers the
 * Sunday-to-Saturday week that has just ended.
 *
 * It is its own file rather than a branch inside weekly.js on purpose: that
 * one runs the reminders and the Monday summaries every morning, and nothing
 * here should be able to disturb it.
 *
 * It does nothing unless the report is switched on in Settings → Email. WHO
 * gets each technician's report is read from the saved settings by notify.js
 * at send time — this file never handles an address.
 *
 * It records the date it last ran in its own small node (not inside the
 * settings record, so saving Settings and this write can never overwrite one
 * another), and refuses to send twice on the same day.
 */

const DEFAULTS = { masterUrl: "https://alignment-api-khaki.vercel.app/api/dpm-alignment" };
const STATE_NODE = "admins/completionReportState";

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
    const finish = async (code, body, now) => {
      await noteRun(masterUrl, writePass, "completion", { via, ymd: now ? now.ymd : "", day: now ? now.day : "",
        result: body.error ? "error" : (body.ran ? "ran" : "skipped"),
        reason: String(body.error || body.reason || "").slice(0, 300), sent: Number(body.sent) || 0 });
      return res.status(code).json(body);
    };

    const notify = require("./notify.js");
    const r = notify.readMaster ? await notify.readMaster(masterUrl)
      : await fetch(masterUrl, { headers: { accept: "application/json" } });
    if (!r.ok) return finish(502, { error: `could not read the master (HTTP ${r.status})` });
    const master = await r.json();

    const comp = (((master.admins || {}).notifyPrefs || {}).completion) || {};
    const state = (master.admins || {}).completionReportState || {};
    const now = centralNow();

    if (!force) {
      if (!comp.on) return finish(200, { skipped: true, reason: "the technician completion report is switched off in Settings → Email" }, now);
      if (now.day !== "monday") return finish(200, { skipped: true, reason: `today is ${now.day} in Central time; this report goes out on Monday morning` }, now);
      if (state.lastSentYmd === now.ymd) return finish(200, { skipped: true, reason: `already sent today (${now.ymd})` }, now);
    }

    let out = null;
    await notify({ method: "POST", query: {}, headers: { host: req.headers.host },
        body: { secret, event: "completion", mode: "run", _master: master } },
      { status() { return this; }, setHeader() {}, json(o) { out = o; return this; }, end() { return this; } });

    // Remember the day only when something really went out, so a failed run
    // can be retried by hand the same morning.
    if (writePass && !force && out && out.sent) {
      try {
        await fetch(masterUrl, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ password: writePass, updates: {
            [STATE_NODE]: { lastSentYmd: now.ymd, lastSentAt: Date.now(), sent: out.sent, reports: out.reports || 0 } } }),
        });
      } catch (e) { console.error("[fixmi-completion] could not record the send date", e && e.message); }
    }

    console.log("[fixmi-completion]", now.ymd, JSON.stringify({ sent: out && out.sent, reports: out && out.reports, reason: out && out.reason }));
    return finish(200, { ran: true, on: now.ymd, ...(out || {}) }, now);
  } catch (e) {
    console.error("[fixmi-completion] crashed", e);
    await noteRun(process.env.FIXMI_MASTER_URL || DEFAULTS.masterUrl, process.env.FIXMI_WRITE_PASSWORD || "", "completion",
      { result: "error", reason: String((e && e.message) || e).slice(0, 300) });
    return res.status(500).json({ error: String((e && e.message) || e) });
  }
};
