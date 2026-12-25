import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
process.env.HUNT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "hb-unit-"));
const S = await import("../lib/store.mjs");
const { judge } = await import("../lib/verdict.mjs");
test.after(() => fs.rmSync(process.env.HUNT_HOME, { recursive: true, force: true }));

test("scope: only the program's domains, exclusions win", () => {
  const p = { name: "x", domains: ["acme.test"], exclude: ["prod.acme.test"] };
  for (const u of ["https://acme.test/", "https://app.acme.test/a", "https://APP.ACME.TEST./a", "http://acme.test:8080/"])
    assert.equal(S.outOfScope(p, u), null, u);
  for (const u of [
    "https://notacme.test/",
    "https://acme.test.evil.com/",
    "https://evil.com/acme.test",
    "https://evil.com/?acme.test",
    "https://acme.test@evil.com/",
    "https://a:b@acme.test/",
    "https://prod.acme.test/",
    "https://x.prod.acme.test/",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "acme.test",
    "https://evil.com\\@acme.test/",
  ])
    assert.ok(S.outOfScope(p, u), u);
});
test("names cannot escape", () => {
  for (const n of ["../x", "a/b", "", "A", ".", "__proto__", "-x"]) assert.throws(() => S.slug(n, "Account"), S.HbError, n);
  assert.throws(() => S.account("acme/constructor"), S.HbError);
});
test("a scope that is too broad is refused", () => {
  for (const d of ["com", "*", "*.com", "ex ample.com", "http://x.com"]) assert.throws(() => S.cleanDomains([d]), S.HbError, d);
  assert.deepEqual(S.cleanDomains(["*.Acme.test", "acme.test"]), ["acme.test"]);
});
test("no program without a scope", () => assert.throws(() => S.create("empty", ["a"]), /scope/));
test("account: alias, color, no duplicates", () => {
  S.setMail("you@example.com");
  assert.deepEqual(S.create("acme", ["a", "b"], { domains: ["acme.test"] }), ["a", "b"]);
  assert.deepEqual(S.create("acme", ["a", "c"]), ["c"]);
  const [a, b] = ["acme/a", "acme/b"].map((r) => S.account(r));
  assert.equal(a.alias, "you+acme-a@example.com");
  assert.notEqual(a.color, b.color);
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(S.HOME, "registry.json")).mode & 0o777, 0o600);
});
test("redact removes tokens and keeps the rest", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcDEF123";
  const s = S.redact(`{"access_token":"abcdefgh","name":"alice","x":"${jwt}"} /cb?code=12345&page=2`);
  for (const x of ["abcdefgh", jwt, "12345"]) assert.ok(!s.includes(x), x);
  for (const x of ["alice", "page=2"]) assert.ok(s.includes(x), x);
});
test("verdict", () => {
  const r = (o) => ({
      who: "a",
      status: 200,
      type: "application/json",
      length: 9,
      hash: "h",
      body: '{"id":1}',
      url: "https://x/y",
      ...o,
    }),
    own = r();
  assert.equal(judge(own, r()).leak, true);
  assert.equal(judge(own, r({ status: 403 })).code, "refused");
  assert.equal(judge(own, r({ hash: "z", body: '{"id":2}' })).code, "same-shape");
  assert.equal(judge(r({ type: "text/html" }), r({ type: "text/html" })).leak, false);
  assert.equal(judge(r({ status: 401 }), r()).code, "no-baseline");
  assert.equal(judge(own, r({ redirected: true })).code, "redirected");
});
test("PAC: only in-scope domains use the proxy, without a fallback", async () => {
  const { pac } = await import("../lib/brave.mjs");
  const find = (reg) => new Function(`${pac(reg)};return FindProxyForURL`)();
  const programs = { acme: { domains: ["acme.test"], accounts: {} } };
  const f = find({ programs, settings: { proxy: { address: "127.0.0.1:8080" } } });
  for (const h of ["acme.test", "APP.acme.test"]) assert.equal(f("", h), "PROXY 127.0.0.1:8080", h);
  for (const h of ["notacme.test", "acme.test.evil.com", "vault.example.org"]) assert.equal(f("", h), "DIRECT", h);
  assert.equal(find({ programs })("", "acme.test"), "DIRECT");
});
test("the proxy address is checked", () => {
  for (const x of ["burp", "127.0.0.1", "a b:80", "x:99999", 'x";:80']) assert.throws(() => S.setProxy(x), S.HbError, x);
  S.setProxy("127.0.0.1:8080");
  assert.equal(S.setting("proxy").address, "127.0.0.1:8080");
  S.setProxy(null);
});
test("the extension id matches the key in the manifest", async () => {
  const { EXT_ID } = await import("../lib/brave.mjs");
  const { createHash } = await import("node:crypto");
  const { key } = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "../ext/manifest.json"), "utf8"));
  assert.equal(
    [...createHash("sha256").update(Buffer.from(key, "base64")).digest("hex").slice(0, 32)]
      .map((c) => String.fromCharCode(97 + parseInt(c, 16)))
      .join(""),
    EXT_ID,
  );
});

test("shared programs file: mandatory proxy, fixed domains, never skipped silently", async () => {
  const { execFileSync } = await import("node:child_process"),
    file = path.join(S.HOME, "programs.json");
  const storeUrl = pathToFileURL(path.join(import.meta.dirname, "..", "lib", "store.mjs")).href,
    braveUrl = pathToFileURL(path.join(import.meta.dirname, "..", "lib", "brave.mjs")).href;
  const run = (code) =>
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const S = await import(${JSON.stringify(storeUrl)}), B = await import(${JSON.stringify(braveUrl)}); try { ${code} } catch (e) { console.log("ERR " + e.message); }`,
      ],
      { env: { ...process.env, HUNT_PROGRAMS: file } },
    ).toString();
  fs.writeFileSync(file, JSON.stringify({ _proxy: { address: "10.0.0.9:8080" }, acme2: { domains: ["acme2.test"] } }));
  assert.match(run(`S.create("acme2", ["a"]); console.log(B.pac())`), /acme2\.test.*10\.0\.0\.9:8080/);
  assert.match(run(`S.create("acme2", ["a"], { domains: ["other.test"] })`), /ERR acme2 is defined in/);
  fs.writeFileSync(file, JSON.stringify({ acme2: { domains: ["acme2.test"] } }));
  assert.match(run(`S.program("acme2")`), /ERR .*_proxy/);
  fs.rmSync(file);
  assert.match(run(`S.program("acme2")`), /ERR Cannot read/);
});
test("experiments: plans that prove nothing are refused", async () => {
  const { check } = await import("../lib/experiment.mjs");
  S.create("lab", ["a", "c"], { url: "https://lab.test", domains: ["lab.test"] });
  const get = { as: "a", request: "GET /p" },
    put = { as: "a", request: "PUT /p", json: { t: "{mark1}" } },
    stream = { as: "c", stream: "/s" };
  const plan = (steps, more) => ({ title: "t", program: "lab", session: "GET /me", steps, ...more }),
    no = (p, re) => assert.throws(() => check(p), re);
  no(plan([{ as: "c", request: "GET /p", expect: "denied" }]), /refusal proves nothing/);
  no(plan([stream, put, { as: "c", mustNotReceive: "{mark1}" }]), /first show that c's stream works/);
  no(plan([put, { as: "c", receives: "{mark1}" }]), /no open stream/);
  no(plan([stream, { as: "c", receives: "{mark1}" }]), /no earlier step sends/);
  no(plan([get], { session: undefined }), /session check/);
  no(plan([get], { session: "POST /me" }), /only read/);
  no(plan([{ ...get, expct: 200 }]), /unknown field "expct"/);
  no(plan([{ as: "z", request: "GET /p" }]), /does not exist/);
  no(plan([{ as: "a", request: "GET /p", stream: "/s" }]), /exactly one/);
  assert.deepEqual(
    check(plan([get, { as: "c", request: "GET /p", expect: "denied" }])).accounts.map((a) => a.label),
    ["a", "c"],
  );
});
test("experiments: every run gets its own marks", async () => {
  const { fillMarks } = await import("../lib/experiment.mjs");
  const x = { steps: [{ json: { t: "{mark1}" } }, { receives: "{mark1}" }, { receives: "{mark2}" }] },
    f = fillMarks(x),
    g = fillMarks(x);
  assert.equal(f.steps[0].json.t, f.steps[1].receives);
  assert.notEqual(f.steps[1].receives, f.steps[2].receives);
  assert.notEqual(f.steps[1].receives, g.steps[1].receives);
});
test("experiments: a session check that answers the same without a login does not count", async () => {
  const { loggedIn } = await import("../lib/experiment.mjs"),
    r = (status, body) => ({ status, body, hash: body });
  assert.equal(loggedIn(r(200, '[{"id":1}]'), r(200, "[]")), true);
  assert.equal(loggedIn(r(200, '{"now":1}'), r(200, '{"now":2}')), false);
  assert.equal(loggedIn(r(401, "{}"), r(401, "{}")), false);
  assert.equal(loggedIn(r(200, "{}"), r(401, "{}")), true);
});

test("debloat: sets our values, and off only takes back what is still ours", async () => {
  const { debloatProfile } = await import("../lib/debloat.mjs");
  const mine = { brave: { containers: { list: [1] }, today: { opted_in: true } } };
  const on = debloatProfile(structuredClone(mine), true);
  assert.equal(on.brave.ai_chat.show_toolbar_button, false);
  assert.deepEqual(on.brave.containers, { list: [1] });
  on.brave.playlist.enabled = true; // changed by hand afterwards
  const off = debloatProfile(on, false);
  assert.equal(off.brave.ai_chat.show_toolbar_button, undefined);
  assert.equal(off.brave.playlist.enabled, true);
  assert.deepEqual(debloatProfile({}, false), {});
});
