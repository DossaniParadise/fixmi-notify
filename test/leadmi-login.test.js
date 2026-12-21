const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");

const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const SA = { project_id: "dpm-trainmi", client_email: "sa@dpm-trainmi.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) };
process.env.LEADMI_SERVICE_ACCOUNT = JSON.stringify(SA);
process.env.POSTMARK_TOKEN = "pm-test";

const MASTER = {
  admins: { a: { email: "itsupport@dossaniparadise.com", tier: "overwatch", name: "itsupport" }, cfg: { updatedAt: 1 } },
  vps: { v1: { email: "Pat@dossaniparadise.com", name: "Pat Lee" } },
  directors: { d1: { email: "bert@dossaniparadise.com", name: "Bert Guerra" } },
  areaCoaches: { c1: { email: "cee@dossaniparadise.com", name: "Cee" } },
  restaurants: { r1: { email: "bk1@dossaniparadise.com", division: "bk", storeName: "BK 1" }, r2: { email: "cw@dossaniparadise.com", division: "carwash" } },
};

const docs = {}, mails = [];
global.fetch = async (url, opt = {}) => {
  const j = (status, body) => ({ ok: status < 300, status, json: async () => body });
  if (url.includes("dpm-alignment")) return j(200, MASTER);
  if (url.includes("oauth2.googleapis.com")) return j(200, { access_token: "at", expires_in: 3600 });
  if (url.includes("firestore.googleapis.com")) {
    const id = url.split("/").pop();
    if (opt.method === "PATCH") { docs[id] = JSON.parse(opt.body); return j(200, docs[id]); }
    return docs[id] ? j(200, docs[id]) : j(404, {});
  }
  if (url.includes("postmarkapp")) { mails.push(JSON.parse(opt.body)); return j(200, { ErrorCode: 0 }); }
  throw new Error("unexpected " + url);
};
const handler = require("../api/leadmi-login.js");
const call = body => new Promise(done => {
  const res = { code: 0, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(b) { done({ code: this.code, body: b }); }, end() { done({ code: this.code }); } };
  handler({ method: "POST", body }, res);
});

test("roles follow LeadMi's order", () => {
  const r = e => handler._t.roleFor(MASTER, e);
  assert.equal(r("itsupport@dossaniparadise.com"), "admin");
  assert.equal(r("pat@dossaniparadise.com"), "support");
  assert.equal(r("bert@dossaniparadise.com"), "director");
  assert.equal(r("cee@dossaniparadise.com"), "coach");
  assert.equal(r("bk1@dossaniparadise.com"), "manager");
  assert.equal(r("cw@dossaniparadise.com"), null);
  assert.equal(r("nobody@x.com"), null);
});

test("status, send, wrong code, right code, one use", async () => {
  assert.deepEqual((await call({ action: "status" })).body.ready, true);
  assert.equal((await call({ action: "send", email: "nobody@x.com" })).code, 404);
  const s = await call({ action: "send", email: " Bert@DossaniParadise.com " });
  assert.equal(s.code, 200);
  assert.equal(mails.length, 1);
  const code = mails[0].Subject.slice(0, 6);
  assert.match(code, /^\d{6}$/);
  assert.equal(mails[0].To, "bert@dossaniparadise.com");
  assert.ok(!JSON.stringify(docs).includes('"' + code + '"'), "code itself is not stored");
  assert.equal((await call({ action: "send", email: "bert@dossaniparadise.com" })).code, 429, "resend too soon");
  const wrong = await call({ action: "verify", email: "bert@dossaniparadise.com", code: code === "000000" ? "111111" : "000000" });
  assert.equal(wrong.code, 400); assert.match(wrong.body.message, /4 tries left/);
  const ok = await call({ action: "verify", email: "bert@dossaniparadise.com", code });
  assert.equal(ok.code, 200); assert.equal(ok.body.role, "director");
  const [h, p, sig] = ok.body.token.split(".");
  assert.ok(crypto.verify("RSA-SHA256", Buffer.from(h + "." + p), publicKey, Buffer.from(sig, "base64url")));
  const payload = JSON.parse(Buffer.from(p, "base64url"));
  assert.equal(payload.claims.lmEmail, "bert@dossaniparadise.com");
  assert.equal(payload.aud, "https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit");
  assert.equal((await call({ action: "verify", email: "bert@dossaniparadise.com", code })).code, 400, "code is one use");
});

test("five wrong tries burn the code", async () => {
  // wait out the resend gap by clearing the send history
  for (const k in docs) delete docs[k];
  await call({ action: "send", email: "cee@dossaniparadise.com" });
  const code = mails[mails.length - 1].Subject.slice(0, 6), bad = code === "123456" ? "654321" : "123456";
  for (let i = 0; i < 5; i++) await call({ action: "verify", email: "cee@dossaniparadise.com", code: bad });
  const r = await call({ action: "verify", email: "cee@dossaniparadise.com", code });
  assert.equal(r.code, 400); assert.equal(r.body.error, "tries");
});
