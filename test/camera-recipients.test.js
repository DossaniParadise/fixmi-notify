/**
 * Who gets emailed about DTiQ camera tickets (Settings → Email → DTiQ camera tickets).
 * Run:  npm test
 */
const test = require("node:test");
const assert = require("node:assert");
const { prefsFrom, recipientsFor } = require("../api/notify.js");

const on = { created: true, status: true, comment: true }, off = { created: false, status: false, comment: false };
const base = { on: true, roles: { director: on, dm: on, gm: on, tech: on, reporter: on, watcher: off }, alwaysTo: ["always@x.com"] };
const cameras = (o = {}) => ({ own: true, roles: { director: off, dm: { ...off, created: true }, gm: off, tech: on, watcher: off }, pri: { dm: { created: ["emergency"] } }, alsoTo: ["it@x.com"], always: false, ...o });
const cam = { storeId: "s", priority: "normal", source: "360iq-alert", createdBy: "360iq-alerts" };
const plain = { storeId: "s", priority: "normal", createdBy: "gm@x.com" };

function who(notifyPrefs, ticket, event = "created") {
  const master = {
    restaurants: { s: { storeName: "S", email: "gm@x.com", assignedDirectorId: "d", assignedAreaCoachIds: ["c"] } },
    directors: { d: { name: "D", email: "dir@x.com" } }, areaCoaches: { c: { name: "C", email: "dm@x.com" } },
    admins: { notifyPrefs },
  };
  return recipientsFor(master, ticket, { prefs: prefsFrom(master), event }).map(x => x.email).sort();
}
const ALL = ["always@x.com", "dir@x.com", "dm@x.com", "gm@x.com"];

test("nothing changes until separate camera rules are switched on", () => {
  assert.deepEqual(who(base, cam), ALL);
  assert.deepEqual(who({ ...base, cameras: cameras({ own: false }) }, cam), ALL);
});
test("separate rules apply to camera tickets only", () => {
  const p = { ...base, cameras: cameras() };
  assert.deepEqual(who(p, plain), ALL);
  assert.deepEqual(who(p, cam), ["it@x.com"]);
  assert.deepEqual(who(p, { ...cam, priority: "emergency" }), ["dm@x.com", "it@x.com"]);
  assert.deepEqual(who(p, cam, "status"), ["it@x.com"]);
});
test("the app's own copy of a ticket, without `source`, is still a camera ticket", () => {
  assert.deepEqual(who({ ...base, cameras: cameras() }, { storeId: "s", priority: "normal", createdBy: "360iq-alerts" }), ["it@x.com"]);
});
test("'Always copy' can be kept for camera tickets", () => {
  assert.deepEqual(who({ ...base, cameras: cameras({ always: true }) }, cam), ["always@x.com", "it@x.com"]);
});
test("one person's camera setting beats the camera table, both ways, and leaves other tickets alone", () => {
  const people = [{ email: "dir@x.com", cam: { roles: { created: true } } }, { email: "dm@x.com", cam: { roles: { created: false } } }];
  const p = { ...base, cameras: cameras(), people };
  assert.deepEqual(who(p, { ...cam, priority: "emergency" }), ["dir@x.com", "it@x.com"]);
  assert.deepEqual(who(p, plain), ALL);
});
test("one person's camera setting works without separate rules", () => {
  const p = { ...base, people: [{ email: "gm@x.com", cam: { roles: { created: false } } }] };
  assert.deepEqual(who(p, cam), ["always@x.com", "dir@x.com", "dm@x.com"]);
  assert.deepEqual(who(p, plain), ALL);
});
test("someone quieted for all tickets is not woken up by the camera table", () => {
  const loud = cameras({ roles: { director: on, dm: on, gm: on }, pri: {} });
  const p = { ...base, cameras: loud, people: [{ email: "dir@x.com", roles: { created: false } }, { email: "dm@x.com", pri: { created: ["emergency"] } }] };
  assert.deepEqual(who(p, cam), ["gm@x.com", "it@x.com"]);
});
test("test mode still diverts, and stays silent when nobody would be emailed", () => {
  const p = { ...base, testMode: true, testTo: ["me@x.com"], cameras: cameras() };
  assert.deepEqual(who(p, cam), ["me@x.com"]);
  assert.deepEqual(who({ ...p, cameras: cameras({ alsoTo: [] }) }, cam), []);
});
