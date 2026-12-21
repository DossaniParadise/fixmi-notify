/**
 * Tests for lib/dtiq-alerts.js (DTiQ 360iQ camera alerts → FixMi tickets).
 * Run:  node --test test/
 * No network: the FixMi master and its write endpoint are faked below.
 */
const test = require("node:test");
const assert = require("node:assert");
const path = require("path");

const backOnline = require("./fixtures/360iq-alert-back-online-denton.json");

/* The same alert, as 360iQ words it when the cameras DROP (wording copied
   from the Dec 17 alerts in the ITSupport inbox). */
function offlineAlert(location, cameras, id = "msg-offline-1") {
  return {
    ...backOnline,
    MessageID: id,
    Subject: `Camera Offline | Location ${location}`,
    HtmlBody: `<p>Hello,</p><p>The camera${cameras.length > 1 ? "s" : ""} at location ${location} lost connection.</p><ul>` +
      cameras.map(c => `<li>Camera name: ${c}</li>`).join("") + `</ul><img src="https://x.awstrack.me/p.gif">`,
  };
}
function onlineAlert(location, cameras, id = "msg-online-1") {
  return {
    ...backOnline,
    MessageID: id,
    Subject: `Camera Offline | Location ${location}`,
    HtmlBody: `<p>Hello,</p><p>The camera at location ${location} \n\thas regained connection.</p><ul>` +
      cameras.map(c => `<li>Camera name: ${c}</li>`).join("") + `</ul>`,
  };
}

/* A small fake FixMi master, shaped like the real one. */
function fakeMaster() {
  return {
    restaurants: {
      r_denton: { storeName: "Burger King #26183 Denton", storeNumber: "26183", division: "bk" },
      r_paris: { storeName: "Burger King #2390 Paris", storeNumber: "02390", division: "bk" },
      r_qs13: { storeName: "Paradise Quick Stop #13 Hooks", storeNumber: "13", division: "cstore" },
      r_bk13: { storeName: "Burger King #13 Nowhere", storeNumber: "13", division: "bk" },
      r_jax: { storeName: "Burger King #25290 Jacksonville", storeNumber: "25290" },
    },
    admins: { ticketSeq: { "26183-IT": 12 } },
    maintenanceTickets: {
      t_old: { shortId: "26183-IT-0012", storeId: "r_denton", category: "it", subcategory: "it_headset_intercom", status: "closed" },
    },
  };
}

/* Fake fetch: GET returns the master, POST records the write and applies it. */
function installFetch(master) {
  const writes = [];
  global.fetch = async (url, opts = {}) => {
    if (!opts.method || opts.method === "GET") return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(master)) };
    if (String(url).includes("postmarkapp.com")) { writes.push({ email: JSON.parse(opts.body) }); return { ok: true, status: 200, json: async () => ({}) }; }
    const body = JSON.parse(opts.body);
    writes.push(body.updates);
    for (const [k, v] of Object.entries(body.updates)) {
      const parts = k.split("/");
      let o = master;
      parts.slice(0, -1).forEach(p => { o[p] = o[p] || {}; o = o[p]; });
      o[parts[parts.length - 1]] = v;
    }
    return { ok: true, status: 200, text: async () => "" };
  };
  return writes;
}

function load(env) {
  Object.assign(process.env, { FIXMI_WRITE_PASSWORD: "x", POSTMARK_TOKEN: "t", DTIQ_ALERTS_ENABLED: "1", ...env });
  delete require.cache[require.resolve("../lib/dtiq-alerts.js")];
  return require("../lib/dtiq-alerts.js");
}

test("recognises a real 360iQ alert and checks it is signed by dtiq.com", () => {
  const m = load();
  assert.equal(m.isDtiqAlert(backOnline), true);
  assert.equal(m._internals.isAuthentic(backOnline), true);
  const forged = { ...backOnline, Headers: [{ Name: "X-Spam-Tests", Value: "SPF_FAIL" }, { Name: "Received-SPF", Value: "fail" }] };
  assert.equal(m._internals.isAuthentic(forged), false);
  const reply = { ...backOnline, From: "bert@dossaniparadise.com", FromFull: { Email: "bert@dossaniparadise.com" } };
  assert.equal(m.isDtiqAlert(reply), false, "an ordinary ticket reply is not an alert");
});

test("reads the HTML-only alert: back online, location, camera", () => {
  const a = load()._internals.parseAlert(backOnline);
  assert.equal(a.kind, "online");
  assert.equal(a.location, "BK - 26183 (Denton)");
  assert.deepEqual(a.cameras, ["Back Door/Menu Board"]);
});

test("reads a lost-connection alert with several cameras", () => {
  const a = load()._internals.parseAlert(offlineAlert("Paradise Quick Stop 13", ["Pumps 1", "Back Door", "Gas Pumps - 2"]));
  assert.equal(a.kind, "offline");
  assert.equal(a.location, "Paradise Quick Stop 13");
  assert.deepEqual(a.cameras, ["Pumps 1", "Back Door", "Gas Pumps - 2"]);
});

test("matches stores by number, by brand when numbers collide, and refuses to guess", () => {
  const { matchStore } = load()._internals;
  const master = fakeMaster();
  assert.equal(matchStore(master, "BK - 26183 (Denton)").storeId, "r_denton");
  assert.equal(matchStore(master, "BK - 2390 (Paris)").storeId, "r_paris", "02390 and 2390 are the same store");
  assert.equal(matchStore(master, "Paradise Quick Stop 13").storeId, "r_qs13", "Quick Stop 13, not Burger King 13");
  assert.equal(matchStore(master, "Tortas - D.F.").storeId, null);
});

test("offline with nothing open → new IT → Camera ticket, numbered like the app", async () => {
  const master = fakeMaster();
  const writes = installFetch(master);
  const sent = [];
  const out = await load().handleDtiqAlert(offlineAlert("BK - 26183 (Denton)", ["Back Office", "Back Door/Menu Board"]), { notify: p => sent.push(p) });
  assert.equal(out.action, "create");
  assert.equal(out.ticket, "26183-IT-0013", "next after the 0012 already used");
  assert.deepEqual(writes[0], { "admins/ticketSeq/26183-IT": 13 }, "number reserved before the ticket is written");
  const t = Object.values(master.maintenanceTickets).find(x => x.shortId === "26183-IT-0013");
  assert.equal(t.category, "it");
  assert.equal(t.subcategory, "it_camera");
  assert.equal(t.status, "unassigned");
  assert.equal(t.source, "360iq-alert");
  assert.equal(t.createdByName, "360iQ Alerts (automatic)");
  assert.match(t.description, /Back Office/);
  assert.equal(sent[0].event, "created");
});

test("another camera at the same store → its own new ticket; the same camera again → nothing", async () => {
  const master = fakeMaster();
  installFetch(master);
  const m = load();
  await m.handleDtiqAlert(offlineAlert("BK - 26183 (Denton)", ["Back Office"], "a1"));
  const other = await m.handleDtiqAlert(offlineAlert("BK - 26183 (Denton)", ["Lobby"], "a2"));
  assert.equal(other.action, "create");
  const repeat = await m.handleDtiqAlert(offlineAlert("BK - 26183 (Denton)", ["Back Office"], "a3"));
  assert.equal(repeat.action, "none", "Back Office is already on an open alert ticket");
  assert.equal(Object.values(master.maintenanceTickets).filter(x => x.source === "360iq-alert").length, 2);
});

test("a ticket someone typed in by hand is never commented on: the alert gets its own ticket", async () => {
  const master = fakeMaster();
  master.maintenanceTickets.t_human = { shortId: "26183-IT-0006", storeId: "r_denton", category: "it", subcategory: "it_camera",
    status: "assigned", description: "Back office camera", comments: [{ id: "c1", text: "old" }] };
  installFetch(master);
  const out = await load().handleDtiqAlert(offlineAlert("BK - 26183 (Denton)", ["Back Office"], "h1"));
  assert.equal(out.action, "create");
  assert.equal(master.maintenanceTickets.t_human.comments.length, 1, "the hand-made ticket is untouched");
});

test("same email twice (Postmark retry) is only handled once", async () => {
  const master = fakeMaster();
  installFetch(master);
  const m = load();
  await m.handleDtiqAlert(offlineAlert("BK - 26183 (Denton)", ["Back Office"], "same-id"));
  const again = await m.handleDtiqAlert(offlineAlert("BK - 26183 (Denton)", ["Back Office"], "same-id"));
  assert.equal(again.reason, "already handled");
});

test("one alert listing two cameras → two tickets, one per camera", async () => {
  const master = fakeMaster();
  installFetch(master);
  const out = await load().handleDtiqAlert(offlineAlert("BK - 26183 (Denton)", ["Back Office", "Back Door/Menu Board"], "two-1"));
  assert.equal(out.tickets.length, 2);
  const mine = Object.values(master.maintenanceTickets).filter(x => x.source === "360iq-alert");
  assert.equal(mine.length, 2);
  mine.forEach(x => assert.equal(Object.keys(x.dtiqAlert.cameras).length, 1, "each ticket holds exactly one camera"));
  const ids = mine.map(x => x.shortId).sort();
  const [n1, n2] = ids.map(s => parseInt(s.split("-").pop(), 10));
  assert.equal(n2, n1 + 1, "numbers follow on from each other");
});

test("camera tickets are always normal priority, even when 3 drop at once", async () => {
  const master = fakeMaster();
  installFetch(master);
  await load().handleDtiqAlert(offlineAlert("BK - 26183 (Denton)", ["Back Office", "Lobby", "Drive Thru"], "three-1"));
  const mine = Object.values(master.maintenanceTickets).filter(x => x.source === "360iq-alert");
  assert.equal(mine.length, 3);
  mine.forEach(x => assert.equal(x.priority, "normal"));
});

test("split: a camera listed twice on an older ticket is treated as one camera", async () => {
  const master = fakeMaster();
  master.maintenanceTickets.t_dup = { shortId: "26183-IT-0008", storeId: "r_denton", category: "it", subcategory: "it_camera",
    status: "unassigned", source: "360iq-alert", priority: "urgent", comments: [],
    dtiqAlert: { cameras: {
      "Lobby": { name: "Lobby", state: "offline", at: 1 },
      "lobby": { name: "Lobby", state: "online", at: 2 },
      "back office": { name: "Back Office", state: "offline", at: 1 } }, messageIds: [] } };
  installFetch(master);
  await load().handleDtiqAlert(onlineAlert("BK - 26183 (Denton)", ["Drive Thru"], "dup-1"));
  const all = Object.values(master.maintenanceTickets).filter(x => x.source === "360iq-alert");
  assert.equal(all.length, 2, "two cameras → two tickets, not three");
  all.forEach(x => assert.equal(x.priority, "normal"));
  const lobby = all.find(x => /Lobby/.test(x.description));
  assert.equal(lobby.status, "finished", "the newest Lobby entry says online");
});

test("a camera back online → its own ticket gets a comment and is marked Finished; the others stay open", async () => {
  const master = fakeMaster();
  installFetch(master);
  const m = load();
  await m.handleDtiqAlert(offlineAlert("BK - 26183 (Denton)", ["Back Office", "Back Door/Menu Board"], "o1"));
  const all = await m.handleDtiqAlert(backOnline);   // the real Denton "regained" email: Back Door/Menu Board
  assert.equal(all.action, "comment+finished");
  const tickets = Object.values(master.maintenanceTickets).filter(x => x.source === "360iq-alert");
  const door = tickets.find(x => /Back Door/.test(x.description));
  const office = tickets.find(x => /Back Office/.test(x.description));
  assert.equal(door.status, "finished");
  assert.ok(door.finishedAt, "finishedAt set, as FixMi does");
  assert.match(door.comments[0].text, /^Back online: Back Door\/Menu Board\. Marked Finished\.$/);
  assert.equal(office.status, "unassigned", "Back Office is still down, so its ticket stays open");
});

test("an older ticket listing two cameras is split into one ticket per camera, with its screenshot comments", async () => {
  const master = fakeMaster();
  master.maintenanceTickets.t_old = { shortId: "26183-IT-0008", storeId: "r_denton", category: "it", subcategory: "it_camera",
    status: "unassigned", source: "360iq-alert", priority: "normal",
    comments: [
      { id: "c1", text: "Back online: Back Door/Menu Board." },
      { id: "c2", text: "360iQ live view, Dec 18 9:30 AM: Back Door/Menu Board is back online. Screenshot attached.", photos: ["https://x/p.png"] },
    ],
    dtiqAlert: { cameras: { "back office": { name: "Back Office", state: "offline" }, "back door_menu board": { name: "Back Door/Menu Board", state: "online" } }, messageIds: ["m0"] } };
  installFetch(master);
  const out = await load().handleDtiqAlert(onlineAlert("BK - 26183 (Denton)", ["Lobby"], "any-alert"));
  assert.ok(out);
  const old = master.maintenanceTickets.t_old;
  assert.deepEqual(Object.values(old.dtiqAlert.cameras).map(x => x.name), ["Back Office"]);
  assert.equal(old.status, "unassigned", "Back Office is still down");
  assert.match(old.description, /Camera offline: Back Office\./);
  assert.match(old.comments.at(-1).text, /Back Door\/Menu Board → 26183-IT-\d{4}/);
  const nt = Object.values(master.maintenanceTickets).find(x => x.splitFrom === "26183-IT-0008");
  assert.ok(nt, "a new ticket was made for the other camera");
  assert.equal(nt.status, "finished", "that camera was already back online");
  assert.equal(nt.comments.length, 2, "both comments about that camera came along");
  assert.deepEqual(nt.comments[1].photos, ["https://x/p.png"], "the screenshot came along");
  // running again changes nothing: every alert ticket now has one camera
  const before = Object.keys(master.maintenanceTickets).length;
  await load().handleDtiqAlert(onlineAlert("BK - 26183 (Denton)", ["Lobby"], "any-alert-2"));
  assert.equal(Object.keys(master.maintenanceTickets).length, before);
});

test("back online with no open ticket does nothing", async () => {
  const master = fakeMaster();
  const writes = installFetch(master);
  const out = await load().handleDtiqAlert(backOnline);
  assert.equal(out.action, "none");
  assert.equal(writes.length, 0);
});

test("unknown store → nothing written, IT gets a fallback email", async () => {
  const master = fakeMaster();
  const writes = installFetch(master);
  const out = await load().handleDtiqAlert(offlineAlert("Tortas - D.F.", ["Front"]));
  assert.equal(out.unmatched, "Tortas - D.F.");
  assert.equal(writes.length, 1);
  assert.match(writes[0].email.Subject, /^\[360iQ alert not filed\]/);
});

test("PREVIEW mode (DTIQ_ALERTS_ENABLED not 1) writes nothing and emails nobody", async () => {
  const master = fakeMaster();
  const writes = installFetch(master);
  const sent = [];
  const out = await load({ DTIQ_ALERTS_ENABLED: "0" }).handleDtiqAlert(offlineAlert("BK - 26183 (Denton)", ["Back Office"]), { notify: p => sent.push(p) });
  assert.equal(out.mode, "PREVIEW");
  assert.equal(out.action, "create");
  assert.equal(writes.length, 0);
  assert.equal(sent.length, 0);
});

/* An Outlook forward from ITSupport of a Dec 17 alert, as Postmark would
   deliver it: new sender, new Message ID, the original 360iQ text inside. */
function forwarded(location, cameras, lost = true, id = "fwd-1") {
  const original = `The camera${cameras.length > 1 ? "s" : ""} at location ${location} ${lost ? "lost connection" : "has regained connection"}.`;
  return {
    From: "ITSupport@dossaniparadise.com",
    FromFull: { Email: "ITSupport@dossaniparadise.com", Name: "Usman Khan" },
    To: "dtiq-alerts@reply.dossaniparadise.com",
    ToFull: [{ Email: "dtiq-alerts@reply.dossaniparadise.com" }],
    OriginalRecipient: "dtiq-alerts@reply.dossaniparadise.com",
    Subject: `FW: Camera Offline | Location ${location}`,
    MessageID: id,
    TextBody: `Thank You,\nUsman Khan\nIT Coordinator\n\n________________________________\nFrom: 360iQSystem@dtiq.com <360iQSystem@dtiq.com>\nSent: Thursday, December 17, 2026 3:15 PM\nTo: Usman Khan <ITSupport@dossaniparadise.com>\nSubject: Camera Offline | Location ${location}\n\nHello,\n\n${original}\n\n` +
      cameras.map(c => `  *   Camera name: ${c}`).join("\n"),
    HtmlBody: "",
    Headers: [{ Name: "X-Spam-Tests", Value: "DKIM_SIGNED,DKIM_VALID,DKIM_VALID_AU,SPF_PASS" }],
  };
}

test("a 360iQ alert forwarded from ITSupport is filed like the original", async () => {
  const m = load();
  const fwd = forwarded("BK - 25290 (Jacksonville)", ["Outside Parking Area 1", "Lobby/Dining Room"]);
  assert.equal(m.isDtiqAlert(fwd), true);
  const a = m._internals.parseAlert(fwd);
  assert.equal(a.kind, "offline");
  assert.equal(a.location, "BK - 25290 (Jacksonville)");
  assert.deepEqual(a.cameras, ["Outside Parking Area 1", "Lobby/Dining Room"]);

  const master = fakeMaster();
  installFetch(master);
  const out = await m.handleDtiqAlert(fwd);
  assert.equal(out.action, "create");
  assert.match(out.ticket, /^25290-IT-0001$/);
  const again = await m.handleDtiqAlert({ ...fwd, MessageID: "fwd-2" });
  assert.equal(again.reason, "already handled", "forwarding the same alert twice files it once");
});

test("a forward from someone not on the forwarders list is not treated as an alert", () => {
  const m = load();
  const fwd = { ...forwarded("BK - 25290 (Jacksonville)", ["Lobby"]), From: "someone@gmail.com", FromFull: { Email: "someone@gmail.com" } };
  assert.equal(m.isDtiqAlert(fwd), false);
});

test("a write the database refuses once (HTTP 500) is retried and succeeds", async () => {
  const master = fakeMaster();
  installFetch(master);
  const real = global.fetch;
  let failed = 0;
  global.fetch = async (url, opts = {}) => {
    if (opts.method === "POST" && !String(url).includes("postmark") && failed === 0) {
      failed++;
      return { ok: false, status: 500, text: async () => '{"error":"Failed to write to database"}' };
    }
    return real(url, opts);
  };
  const out = await load().handleDtiqAlert(offlineAlert("BK - 26183 (Denton)", ["Back Office"], "retry-1"));
  assert.equal(out.action, "create");
  assert.equal(failed, 1);
  assert.ok(Object.values(master.maintenanceTickets).some(t => t.source === "360iq-alert"), "ticket written on the retry");
});

test("a back-online update writes only the changed fields, never the whole ticket", async () => {
  const master = fakeMaster();
  const writes = installFetch(master);
  const m = load();
  await m.handleDtiqAlert(offlineAlert("BK - 26183 (Denton)", ["Back Office", "Lobby"], "p1"));
  const id = Object.keys(master.maintenanceTickets).find(k => master.maintenanceTickets[k].source === "360iq-alert" && /Lobby/.test(master.maintenanceTickets[k].description));
  writes.length = 0;
  await m.handleDtiqAlert(onlineAlert("BK - 26183 (Denton)", ["Lobby"], "p2"));
  const keys = Object.keys(writes[0]);
  assert.ok(keys.includes(`maintenanceTickets/${id}/comments/0`));
  assert.ok(!keys.includes(`maintenanceTickets/${id}`), "the ticket itself is not rewritten");
  assert.match(master.maintenanceTickets[id].comments[0].text, /^Back online: Lobby\. Marked Finished\.$/);
});

test("camera names with a slash never become a database field name", async () => {
  const master = fakeMaster();
  const writes = installFetch(master);
  const m = load();
  await m.handleDtiqAlert(offlineAlert("BK - 25290 (Jacksonville)", ["Outside Parking Area 1", "Lobby/Dining Room"], "s1"));
  const bad = (o, path = "") => Object.entries(o || {}).flatMap(([k, v]) =>
    [...(/[.$#[\]/]/.test(k) && path ? [path + "/" + k] : []), ...(v && typeof v === "object" ? bad(v, path + "/" + k) : [])]);
  writes.forEach(w => Object.values(w).forEach(v => assert.deepEqual(bad(v, "x"), [], "no . $ # [ ] / inside any key")));
  const names = Object.values(master.maintenanceTickets).filter(x => x.source === "360iq-alert")
    .flatMap(x => Object.values(x.dtiqAlert.cameras).map(c => c.name)).sort();
  assert.deepEqual(names, ["Lobby/Dining Room", "Outside Parking Area 1"]);
  const back = await m.handleDtiqAlert(onlineAlert("BK - 25290 (Jacksonville)", ["Lobby/Dining Room"], "s2"));
  assert.equal(back.action, "comment+finished");
});

test("alert tickets never carry an email address FixMi would mail back to itself", async () => {
  const master = fakeMaster();
  installFetch(master);
  const sent = [];
  await load().handleDtiqAlert(offlineAlert("BK - 26183 (Denton)", ["Back Office"], "loop-1"), { notify: p => sent.push(p) });
  const t = Object.values(master.maintenanceTickets).find(x => x.source === "360iq-alert");
  assert.ok(!String(t.createdBy).includes("@"), "reporter is not an email address");
  assert.ok(!String(sent[0].actorEmail).includes("@"));
});

test("FixMi's own ticket email arriving at the alerts address is ignored, not posted as a comment", async () => {
  const m = load();
  const echo = { ...backOnline, From: "randm@dossaniparadise.com", FromFull: { Email: "randm@dossaniparadise.com" },
    Subject: "[13-IT-0003] Paradise Quick Stop #13 — IT", TextBody: "New comment from Itsupport", HtmlBody: "" };
  assert.equal(m.isDtiqAlert(echo), false);
  assert.equal(m.isToAlertsAddress(echo), true, "inbound.js drops it before ticket-reply matching");
});

test("matchStore: store number wins over a street number in brackets (Temple 31'st)", () => {
  const { matchStore } = require("../lib/dtiq-alerts.js")._internals;
  const master = { restaurants: {
    t31: { storeNumber: "28591", storeName: "BK Temple 31st", division: "bk" },
    tmp: { storeNumber: "26144", storeName: "BK North Temple", division: "bk" },
    q31: { storeNumber: "31", storeName: "Other 31", division: "other" },
  } };
  assert.strictEqual(matchStore(master, "BK - 28591 (Temple 31'st)").storeId, "t31");
  assert.strictEqual(matchStore(master, "BK - 28591 (Temple 31st)").storeId, "t31");
  assert.strictEqual(matchStore(master, "BK - 26144 (North Temple)").storeId, "tmp");
});

/* ── Whole store down (Usman, Dec 21) — replays Hooks, Dec 20 ─────────────── */
const HOOKS = "BK - 26015 (Hooks)";
const HOOKS_CAMS = ["Cooler", "Dry Storage", "Expeditor Station", "Storage Area", "Outside DT Window", "Pumps",
  "Outside DT Stack 360", "DT POS 2", "DT POS 1", "FC POS 1", "Kitchen 360", "FC POS 2", "Office", "Dining 360"];
function hooksMaster() {
  const m = fakeMaster();
  m.restaurants.r_hooks = { storeName: "Burger King #26015 Hooks", storeNumber: "26015", division: "bk" };
  m.admins.ticketSeq["26015-IT"] = 6;
  return m;
}

test("camera count lookup ignores punctuation and finds stores by number", () => {
  const { cameraTotal } = load()._internals;
  assert.equal(cameraTotal(HOOKS), 14);
  assert.equal(cameraTotal("BK - 28591 (Temple 31'st)"), cameraTotal("BK - 28591 (Temple 31st)"));
  assert.ok(cameraTotal("BK - 28591 (Temple 31'st)") > 0);
  assert.equal(cameraTotal("Some Store Not In 360iQ"), 0);
});

test("whole store down → ONE Emergency System down ticket, one email", async () => {
  const master = hooksMaster();
  installFetch(master);
  const sent = [];
  const out = await load().handleDtiqAlert(offlineAlert(HOOKS, HOOKS_CAMS, "h1"), { notify: p => sent.push(p) });
  assert.equal(out.systemDown, true);
  const ts = Object.values(master.maintenanceTickets).filter(x => x.source === "360iq-alert");
  assert.equal(ts.length, 1, "one ticket, not 14");
  assert.equal(ts[0].shortId, "26015-IT-0007");
  assert.equal(ts[0].priority, "emergency");
  assert.match(ts[0].description, /SYSTEM DOWN: all 14 cameras offline/);
  assert.equal(Object.keys(ts[0].dtiqAlert.cameras).length, 14);
  assert.equal(sent.length, 1);
});

test("partial outage (some cameras) → one Normal ticket per camera, as before", async () => {
  const master = hooksMaster();
  installFetch(master);
  const out = await load().handleDtiqAlert(offlineAlert(HOOKS, HOOKS_CAMS.slice(0, 3), "p1"));
  assert.ok(!out.systemDown);
  const ts = Object.values(master.maintenanceTickets).filter(x => x.source === "360iq-alert");
  assert.equal(ts.length, 3);
  assert.ok(ts.every(t => t.priority === "normal"));
});

test("Hooks weekend: down, back in two parts, down again, back → 2 tickets, 4 emails, Finished ones untouched", async () => {
  const master = hooksMaster();
  installFetch(master);
  const m = load();
  const sent = [];
  const notify = p => sent.push(p);
  await m.handleDtiqAlert(offlineAlert(HOOKS, HOOKS_CAMS, "a1"), { notify });                       // 1:15 AM all down
  const first = Object.values(master.maintenanceTickets).find(x => x.shortId === "26015-IT-0007");
  await m.handleDtiqAlert(onlineAlert(HOOKS, HOOKS_CAMS.filter((_, i) => i !== 2 && i < 9 || [10, 11, 12, 13].includes(i)).slice(0, 9), "a2"), { notify }); // 9 back
  assert.equal(first.status, "unassigned", "still open while some are down");
  assert.match(first.comments[0].text, /9 of 14 cameras back\. Still offline:/);
  const left = Object.values(first.dtiqAlert.cameras).filter(x => x.state !== "online").map(x => x.name);
  await m.handleDtiqAlert(onlineAlert(HOOKS, left, "a3"), { notify });                               // the rest back
  assert.equal(first.status, "finished");
  assert.match(first.comments[1].text, /All cameras back — marked Finished/);
  // also: the System down ticket was not split by the next alert
  assert.equal(Object.keys(first.dtiqAlert.cameras).length, 14);

  await m.handleDtiqAlert(offlineAlert(HOOKS, HOOKS_CAMS, "b1"), { notify });                       // 8:15 PM all down again
  const second = Object.values(master.maintenanceTickets).find(x => x.shortId === "26015-IT-0008");
  assert.ok(second, "a fresh ticket for the second outage");
  const firstComments = first.comments.length;
  await m.handleDtiqAlert(onlineAlert(HOOKS, HOOKS_CAMS, "b2"), { notify });                        // 10:15 PM all back
  assert.equal(second.status, "finished");
  assert.equal(first.comments.length, firstComments, "the Finished ticket from the first outage is not commented on");

  assert.equal(Object.values(master.maintenanceTickets).filter(x => x.source === "360iq-alert").length, 2);
  assert.deepEqual(sent.map(p => p.event), ["created", "status", "created", "status"], "email on open and on Finished only");
});

test("a single camera alert while the store is System down adds no ticket", async () => {
  const master = hooksMaster();
  installFetch(master);
  const m = load();
  await m.handleDtiqAlert(offlineAlert(HOOKS, HOOKS_CAMS, "s1"));
  const out = await m.handleDtiqAlert(offlineAlert(HOOKS, ["Office"], "s2"));
  assert.equal(out.action, "none");
  assert.equal(Object.values(master.maintenanceTickets).filter(x => x.source === "360iq-alert").length, 1);
});
