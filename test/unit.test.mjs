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
  // A trailing dot is the same host, so it may not slip past a mandatory proxy; an excluded domain is not ours to intercept.
  assert.equal(f("", "app.acme.test."), "PROXY 127.0.0.1:8080");
  const g = find({
    programs: { acme: { domains: ["acme.test"], exclude: ["status.acme.test"], accounts: {} } },
    settings: { proxy: { address: "127.0.0.1:8080" } },
  });
  assert.equal(g("", "a.status.acme.test"), "DIRECT");
  assert.equal(g("", "app.acme.test"), "PROXY 127.0.0.1:8080");
  const { pins } = await import("../lib/brave.mjs"),
    pin = "A".repeat(43) + "=";
  assert.equal(pins({ programs, settings: { proxy: { address: "127.0.0.1:8080", pin } } }), pin);
});
test("PAC: the debugging port never goes through a proxy, also when this computer is in scope", async () => {
  const { pac, notThrough } = await import("../lib/brave.mjs"),
    reg = { programs: { acme: { domains: ["127.0.0.1"], accounts: {} } }, settings: { proxy: { address: "127.0.0.1:8080" } } },
    f = new Function(`${notThrough(pac(reg), 4321)};return FindProxyForURL`)();
  for (const u of ["http://127.0.0.1:4321/json", "ws://127.0.0.1:4321/x", "http://127.0.0.1:4321"])
    assert.equal(f(u, "127.0.0.1"), "DIRECT", u);
  for (const u of ["http://127.0.0.1:43210/", "http://127.0.0.1/:4321/"])
    assert.equal(f(u, "127.0.0.1"), "PROXY 127.0.0.1:8080", u);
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
  const got = { as: "c", receives: "{mark1}" };
  no(plan([stream, put, got, { as: "c", mustNotReceive: "{mark1}" }]), /already received/);
  no(
    plan([
      { ...get, headers: { "X-Team": "1" } },
      { as: "c", request: "GET /p", expect: "denied" },
    ]),
    /refusal proves nothing/,
  );
  no(plan([get, { as: "c", request: "GET /p", expect: "denied", lacks: "secret" }]), /normally gives "secret"/);
  no(plan([get], { cleanup: [{ ...get, expect: "denied" }] }), /has to work/);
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
  assert.equal(loggedIn(r(200, "{}"), { error: "Failed to fetch" }), false);
  assert.equal(loggedIn(r(200, "{}"), { error: "redirected to login.test", blocked: true }), true);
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

test("redact: headers, cookies and form fields", () => {
  for (const [text, gone] of [
    ["Authorization: Bearer abc.def-1234567890", "abc.def"],
    ["authorization: bearer 9abcdefgh", "9abc"],
    ["Authorization: Basic dXNlcjpwYXNzMTIz", "dXNlcj"],
    ['{"authorization":"opaque-value-1"}', "opaque"],
    ["Cookie: sid=1; theme=dark", "sid"],
    ["password=hunter22&user=a", "hunter22"],
  ])
    assert.ok(!S.redact(text).includes(gone), text);
  for (const text of ["Basic information about the project", "Bearer authentication is used"]) assert.equal(S.redact(text), text);
});
test("verdict: the owner's data with another time or request number is still a leak", async () => {
  const { judge } = await import("../lib/verdict.mjs"),
    r = (who, o) => ({ who, status: 200, type: "application/json", hash: JSON.stringify(o), length: 9, body: JSON.stringify(o) });
  const invoice = { id: 7, owner: "alice", total: 120, at: 1 };
  assert.equal(judge(r("a", invoice), r("b", { ...invoice, at: 2 })).leak, true);
  assert.equal(judge(r("a", invoice), r("b", { id: 8, owner: "bob", total: 5, at: 2 })).leak, false);
  assert.equal(judge(r("a", { id: 1, name: "alice", plan: "free" }), r("b", { id: 2, name: "bob", plan: "free" })).leak, false);
});
const answer = (who, o, more) => {
  const body = JSON.stringify(o);
  return { who, status: 200, type: "application/json", hash: body, length: body.length, body, ...more };
};
test("verdict: a missing field, an extra field or another order does not hide the owner's data", async () => {
  const { judge, sign } = await import("../lib/verdict.mjs"),
    is = (a, b) => sign(judge(answer("a", a), answer("b", b)));
  const A = { id: 1, name: "Secret", email: "a@x.test", iban: "NL01", total: 55 },
    B = { id: 9, name: "Own", email: "b@x.test", iban: "NL02", total: 1 },
    less = { id: 1, name: "Secret", email: "a@x.test", iban: "NL01" };
  assert.equal(is(A, less), "!");
  assert.equal(is(A, { ...A, role: "viewer" }), "!");
  assert.equal(is(A, { ...A, total: null }), "!");
  assert.equal(is(A, { invoice: A }), "!", "in another wrapper");
  assert.equal(is([A, B], [B, A]), "!");
  assert.equal(is({ items: [A] }, { items: [B, A] }), "!");
  assert.equal(is({ me: { id: 1 }, items: [A] }, { me: { id: 2 }, items: [A] }), "!");
  assert.match(judge(answer("a", [A, { ...A, id: 2 }]), answer("b", [A])).text, /1 of the 2 items/);
  // Not sure: a small part, or nothing to recognize the object by.
  assert.equal(is(A, { id: 1, name: "Secret" }), "?");
  assert.equal(is({ email: "a@x.test", ts: 1 }, { email: "a@x.test", ts: 2 }), "?");
  assert.equal(is({ id: 1, team: { id: 5, mail: "t@x.test" } }, { id: 2, team: { id: 5, mail: "t@x.test" } }), "?");
});
test("verdict: someone's own data and empty answers are no leak", async () => {
  const { judge, sign } = await import("../lib/verdict.mjs"),
    is = (a, b) => sign(judge(answer("a", a), answer("b", b)));
  const own = (id, name) => ({ id, name, plan: "free", lang: "en", country: "NL" });
  assert.equal(is(own(1, "Alice"), own(2, "Bob")), " ");
  assert.equal(is({ id: 1, plan: { id: 3, name: "Free" } }, { id: 2, plan: { id: 3, name: "Free" } }), " ");
  assert.equal(is({ items: [own(1, "Alice")], page: 1, per_page: 20 }, { items: [], page: 1, per_page: 20 }), " ");
  assert.equal(is({ status: "success", data: own(1, "Alice") }, { status: "success", data: null }), " ");
  assert.equal(judge(answer("a", []), answer("b", [])).code, "empty");
  const board = (visits) => ({ visits, plan: "free", currency: "EUR", locale: "nl-NL", timezone: "Europe/Amsterdam" });
  assert.equal(is(board(14), board(3)), " ", "the same default settings");
  assert.equal(is({ ...board(14), phone: "+31600000001" }, { ...board(3), phone: "+31600000001" }), "?");
});
test("verdict: GraphQL refuses with status 200", async () => {
  const { judge } = await import("../lib/verdict.mjs"),
    denied = { data: { invoice: null }, errors: [{ message: "denied" }] },
    good = { data: { invoice: { id: 7, owner: "alice" } } };
  assert.equal(judge(answer("a", denied), answer("b", denied)).code, "no-baseline");
  assert.equal(judge(answer("a", good), answer("b", denied)).code, "refused");
  assert.equal(judge(answer("a", good), answer("b", { ...good, errors: [{ message: "one field failed" }] })).leak, true);
});
test("verdict: = only when someone without a login gets the same", async () => {
  const { judgeAll, sign } = await import("../lib/verdict.mjs"),
    A = { id: 7, owner: "alice", total: 120, note: "x" },
    part = { id: 7, owner: "alice", total: 120 },
    signs = (b, anon) => judgeAll([answer("a", A), answer("b", b), answer("anonymous", anon, { anon: true })]).map(sign);
  assert.deepEqual(signs(A, A), ["=", "="]);
  assert.deepEqual(signs(part, part), ["=", "="]);
  assert.deepEqual(signs(A, part), ["!", "="], "b gets more than a visitor");
  assert.deepEqual(signs(A, { error: "login" }), ["!", " "]);
  // Something that changes with every answer.
  assert.deepEqual(signs({ ...A, note: "y" }, { ...A, note: "z" }), ["=", "="]);
  assert.deepEqual(signs({ ...A, note: "y" }, part), ["!", "="], "a visitor does not get that field");
  assert.deepEqual(signs({ ...A, note: "y" }, { ...A, note: null }), ["!", "="]);
  assert.deepEqual(signs({ ...A, note: "y" }, { ...part, total: 0, note: "z" }), ["!", "?"], "a visitor gets another total");
});
test("logins: only a request that fails without a login is proof", async () => {
  const { checkLogins } = await import("../lib/session.mjs"),
    at = (p) => `https://x.test${p}`,
    [a, b] = ["a", "b"].map((label) => ({ label, ref: `x/${label}` }));
  let inside = ["a", "b"];
  const sent = [];
  const send = async (acct, url, { anon }) => {
    const p = new URL(url).pathname,
      who = !anon && inside.includes(acct.label) ? acct.label : null;
    sent.push(`${anon ? "-" : acct.label} ${p}`);
    if (p === "/news") return answer("", { n: sent.length, ...(sent.length % 2 ? { extra: 1 } : {}) }); // differs by itself
    if (p === "/me") return answer("", { user: who && { name: who } });
    if (p === "/down") throw new Error("no answer");
    return who === p.slice(1, 2) ? answer("", { of: who }) : answer("", {}, { status: 401 });
  };
  const missing = async (urls, more) =>
    (await checkLogins([a, b], { urls: urls.map(at), send, ...more })).missing.map((x) => x.label);
  assert.deepEqual(await missing(["/a1", "/me"]), []);
  assert.deepEqual(await missing(["/a1"]), ["b"], "refused for b, just as without a login");
  assert.deepEqual(await missing(["/news", "/down"]), ["a", "b"], "public, or no answer");
  const own = { "x/b": { requests: [{ method: "GET", url: at("/b1") }] } };
  assert.deepEqual(await missing(["/a1"], { watchers: own }), [], "b's own app has the proof");
  assert.deepEqual(await missing(["/me"], { session: at("/a1"), watchers: own }), ["b"], "only the address you give counts");
  await assert.rejects(missing([], { session: at("/down") }), /no answer without a login/);
  sent.length = 0;
  await missing(Array.from({ length: 50 }, (_, i) => `/c${i}`));
  assert.ok(sent.length <= 18, `a check stays small: ${sent.length}`);
  inside = ["a"];
  assert.deepEqual(await missing(["/me"]), ["b"], "200 with nobody in it is no login");
  inside = ["a", "b"];
  const c = await checkLogins([a, b], { urls: [at("/me")], send });
  assert.deepEqual(await c.again(), []);
  inside = ["a"];
  assert.deepEqual(await c.again(), [b]);
});
test("GraphQL: only a text that we can read, with nothing but queries, counts as reading", async () => {
  const { graphql, reads } = await import("../lib/graphql.mjs"),
    at = "https://x.test/graphql",
    q = (query, more) => JSON.stringify({ query, ...more }),
    post = (body) => reads("POST", at, body);
  for (const text of [
    "{ me { id } }",
    "query { me { id } }",
    'query Q($a: In = {x: "}"}, $b: [ID!]) @live(if: {a: 1}) { me(a: $a) { ...F } } fragment F on User { id }',
    "fragment mutation on User { id } query Q { me { ...mutation } }",
    '# mutation M { x }\nquery Q { me(note: "mutation { x }") { id mutation } }',
    'query Q { a(t: """ } " mutation \\""" { """) { id } }',
    "query A { a } query B { b }",
  ])
    assert.equal(post(q(text)), true, text);
  for (const text of [
    "mutation { pay }",
    "mutation Pay { pay { id } }",
    "subscription S { news }",
    "query A { a } mutation B { b }",
    "{ a } mutation { b }",
    "#\nmutation { b }",
    "#\rmutation { b }",
    '"text" mutation { b }',
    "fragment F on X { id }",
    "query Q { a",
    "query Q { a } }",
    "query Q { a(x: [1) ] }",
    'query Q { a(x: "open) }',
    "extend type A { b }",
    "shoes",
    "",
  ])
    assert.equal(post(q(text)), false, text);
  assert.equal(post(q("query A { a } mutation B { b }", { operationName: "A" })), false, "any mutation in the text is enough");
  assert.equal(post(q("{ a }", { documentId: "7" })), false, "the server may run the stored one");
  assert.equal(post(`[${q("{ a }")},${q("{ b }")}]`), true);
  assert.equal(post(`[${q("{ a }")},${q("mutation { b }")}]`), false);
  for (const body of ["[]", "null", "{}", "x", undefined, '{"query":"shoes"}', '{"amount":5}'])
    assert.deepEqual([graphql(body), post(body)], [null, false], body);
  const stored = graphql('{"operationName":"GetMe","extensions":{"persistedQuery":{"sha256Hash":"ab"}}}');
  assert.deepEqual([stored.name, stored.hidden, stored.reads], ["GetMe", true, false]);
  assert.equal(graphql(q("query GetMe { me }")).name, "GetMe");
  assert.equal(graphql(q("query @live { me }")).name, "");
  assert.equal(reads("PUT", at, q("{ a }")), false);
  assert.equal(reads("GET", `${at}?query=${encodeURIComponent("{ a }")}`), true);
  assert.equal(reads("GET", `${at}?query=${encodeURIComponent("mutation { a }")}`), false);
  assert.equal(reads("GET", `${at}?query=shoes`), true);
  const { compare, send } = await import("../lib/request.mjs"),
    [a, b] = ["acme/a", "acme/b"].map((r) => S.account(r)),
    pay = { method: "POST", body: q("mutation { pay }") };
  await assert.rejects(send(a, "https://acme.test/graphql", pay), /--write/);
  await assert.rejects(compare([a, b], "https://acme.test/graphql", pay), /only reads/);
});
test("GraphQL: the app's own code tells what a stored query does, and in doubt it is not repeated", async () => {
  const { learnFrom } = await import("../lib/appcode.mjs"),
    { graphql, reads } = await import("../lib/graphql.mjs"),
    { repeatable, skipped } = await import("../lib/replay.mjs"),
    { compare, send } = await import("../lib/request.mjs"),
    all = (...sources) => Object.fromEntries(sources.reduce((k, s) => learnFrom(s, k), new Map())),
    ast = (kind, name) => `{kind:"OperationDefinition",operation:"${kind}",name:{kind:"Name",value:"${name}"}}`,
    parsed = JSON.stringify({ kind: "OperationDefinition", operation: "mutation", name: { kind: "Name", value: "A" } });
  assert.deepEqual(all(ast("query", "A") + ast("mutation", "B") + ast("subscription", "C")), {
    A: "query",
    B: "mutation",
    C: "subscription",
  });
  assert.deepEqual(all(ast("query", "query") + ast("mutation", "mutation")), { query: "query", mutation: "mutation" });
  assert.deepEqual(all(ast("mutation", "query")), { query: "mutation" });
  assert.deepEqual(all(parsed), { A: "mutation" });
  assert.deepEqual(all(`JSON.parse(${JSON.stringify(parsed)})`), { A: "mutation" });
  assert.deepEqual(all('params:{id:"1",metadata:{},name:"A",operationKind:"mutation",text:null}'), { A: "mutation" });
  assert.deepEqual(
    all(
      "gql`\n  query A($id: ID!) { a }\n`",
      JSON.stringify("mutation B {\n b }"),
      JSON.stringify("\nquery C(\n $id: ID) { c }"),
    ),
    {
      A: "query",
      B: "mutation",
      C: "query",
    },
  );
  assert.deepEqual(all('"query failed (again)"', "the query A { x }"), {});
  assert.deepEqual(all(ast("query", "A"), ast("mutation", "A"), ast("query", "A")), { A: "unclear" });

  const kinds = new Map(Object.entries({ Get: "query", Pay: "mutation", Odd: "unclear" })),
    url = "https://acme.test/graphql",
    extensions = { persistedQuery: { sha256Hash: "x" } },
    stored = (operationName, more) => JSON.stringify({ operationName, variables: {}, extensions, ...more }),
    ok = (body, k = kinds) => reads("POST", url, body, k);
  assert.equal(ok(stored("Get")), true);
  assert.equal(reads("POST", url, stored("Get")), false, "without the app's code we do not know");
  assert.equal(ok(stored("Get", { documentId: "7" })), true);
  for (const no of [
    stored("Pay"),
    stored("Odd"),
    stored("Other"),
    stored(""),
    stored("Get", { surprise: 1 }),
    stored("Get", { query: "??" }),
    stored("Get", { query: "mutation Get { pay }" }),
    `[${stored("Get")},${stored("Pay")}]`,
  ])
    assert.equal(ok(no), false, no);
  assert.equal(ok(`[${stored("Get")},${stored("Get")}]`), true);
  assert.deepEqual(
    ["Pay", "Odd", "Other"].map((x) => graphql(stored(x), kinds).hidden),
    [false, true, true],
  );
  const seen = ["Get", "Pay"].map((op) => ({ method: "POST", url, op, body: stored(op) }));
  assert.equal(repeatable(seen).length, 0);
  assert.deepEqual(
    repeatable(seen, kinds).map((r) => graphql(r.body).name),
    ["Get"],
  );
  assert.deepEqual(skipped(seen, kinds).slice(1), ["  POST /graphql  (Pay)"]);
  const [a, b] = ["acme/a", "acme/b"].map((r) => S.account(r));
  await assert.rejects(send(a, url, { method: "POST", body: stored("Pay"), kinds }), /--write/);
  await assert.rejects(compare([a, b], url, { method: "POST", body: stored("Pay"), kinds }), /only reads/);
  await assert.rejects(compare([a, b], url, { method: "POST", body: stored("Get") }), /only reads/);
});
test("verdict: GraphQL answers: the kind of object, a cursor and the cost of a request say nothing", async () => {
  const { judge, sign } = await import("../lib/verdict.mjs"),
    of = (x, y) => judge(answer("a", x), answer("b", y)),
    list = (...names) => ({
      data: {
        orders: {
          __typename: "OrderConnection",
          edges: names.map((name, i) => ({
            __typename: "OrderEdge",
            cursor: `YXJyYXk6${i}xx`,
            node: { __typename: "Order", name },
          })),
          pageInfo: { endCursor: "YXJyYXk6MQxx", hasNextPage: true },
        },
      },
    });
  assert.equal(sign(of(list("lamp", "desk"), list("bike", "pen"))), " ");
  assert.equal(sign(of(list("lamp", "desk"), list("lamp", "desk"))), "!");
  assert.equal(
    sign(of({ ...list("lamp"), extensions: { cost: 123456 } }, { ...list("bike"), extensions: { cost: 123456 } })),
    " ",
  );
  assert.equal(sign(of({ ...list("lamp"), extensions: { cost: 1 } }, { ...list("lamp"), extensions: { cost: 2 } })), "!");
  assert.equal(of({ data: { __typename: "Query" } }, { data: { __typename: "Query" } }).code, "empty");
  assert.equal(of({ data: { order: { id: 7, name: "lamp" } } }, { data: { order: null } }).text, "gets no data");
  assert.equal(of({ data: { order: null } }, { data: { order: null } }).code, "empty");
  const pageInfo = { hasNextPage: false, hasPreviousPage: false, endCursor: null },
    none = { data: { orders: { __typename: "OrderConnection", edges: [], pageInfo } } };
  assert.equal(of(none, none).code, "empty", "an empty list");
  const user = { name: "Alice Jones", email: "a@x.test" };
  assert.equal(sign(of({ data: { x: 1 }, user }, { data: null, user })), "!", "no GraphQL: the rest of the answer counts too");
});
test("sweep and record: which requests are repeated, and how they are shown", async () => {
  const { repeatable, title } = await import("../lib/replay.mjs"),
    url = "https://x.test/graphql",
    body = JSON.stringify({ query: "query Q { a }", variables: { id: 5, token: "abcdefgh" } }),
    other = JSON.stringify({ query: "query Q { a }", variables: { id: 6 } });
  const list = repeatable([
    { method: "GET", url: "https://x.test/a", t: 1 },
    { method: "GET", url: "https://x.test/a", t: 2 },
    { method: "POST", url, body, t: 3 },
    { method: "POST", url, body, t: 4 },
    { method: "POST", url, body: other },
    { method: "POST", url, body: JSON.stringify({ query: "mutation { a }" }) },
    { method: "POST", url },
    { method: "DELETE", url: "https://x.test/a" },
  ]);
  assert.deepEqual(list, [
    { method: "GET", url: "https://x.test/a" },
    { method: "POST", url, body },
    { method: "POST", url, body: other },
  ]);
  assert.equal(title(list[0]), "/a");
  assert.equal(title(list[1]), '/graphql  Q {"id":5,"token":"[redacted]"}');
  assert.ok(!title({ url, body: JSON.stringify({ query: "{ a }", operationName: "\x1b[2J" }) }).includes("\x1b"));
});
test("logins: a GraphQL query is proof too, also when a refusal has status 200", async () => {
  const { checkLogins } = await import("../lib/session.mjs"),
    [a, b] = ["a", "b"].map((label) => ({ label, ref: `x/${label}` })),
    ask = (query) => ({ method: "POST", url: "https://x.test/graphql", body: JSON.stringify({ query }) });
  let inside = ["a", "b"];
  const send = async (acct, url, { anon, body }) => {
    const me = !anon && inside.includes(acct.label),
      { query } = JSON.parse(body);
    if (query === "{ news }") return answer("", { data: { news: me ? "x" : ["y"] } });
    if (query === "{ viewer }") return answer("", { data: { viewer: me ? { name: acct.label } : null } });
    return answer("", me ? { data: { a: 1 } } : { data: null, errors: [{ message: "log in" }] });
  };
  const missing = async (...q) => (await checkLogins([a, b], { urls: q.map(ask), send })).missing.map((x) => x.label);
  assert.deepEqual(await missing("{ news }"), ["a", "b"], "everyone gets something");
  assert.deepEqual(await missing("{ viewer }"), []);
  assert.deepEqual(await missing("{ secret }"), []);
  inside = ["a"];
  assert.deepEqual(await missing("{ viewer }", "{ secret }"), ["b"]);
});
test("sweep: lists what it did not test, without surprises from the app", async () => {
  const { skipped } = await import("../lib/replay.mjs"),
    r = (method, p, op = "") => ({ method, url: `https://x.test${p}`, op });
  assert.deepEqual(skipped([r("GET", "/a")]), []);
  const out = skipped([
    r("GET", "/a"),
    r("POST", "/graphql", "GetMe"),
    r("POST", "/graphql", "\x1b[2JOrders"),
    r("PUT", "/b?token=abc"),
  ]);
  assert.match(out[0], /3 other requests/);
  assert.deepEqual(out.slice(1), ["  POST /graphql  2x  (GetMe, 2JOrders)", "  PUT /b"]);
  const stored = { ...r("POST", "/graphql", "GetMe"), body: '{"operationName":"GetMe"}' };
  assert.match(skipped([stored]).at(-1), /stored queries/);
  assert.match(skipped(Array.from({ length: 13 }, (_, i) => r("POST", `/p${i}`))).at(-1), /3 more addresses/);
});
test("hb: unknown options are refused, lists add up", async () => {
  const { spawnSync } = await import("node:child_process"),
    hb = (...a) =>
      spawnSync(process.execPath, [path.join(import.meta.dirname, "../hb.mjs"), ...a], { encoding: "utf8", env: process.env });
  assert.match(hb("new", "opt", "a", "--domain", "opt.test").stderr, /Unknown option --domain/);
  assert.equal(hb("new", "opt", "a", "--domains", "opt.test", "--domains", "opt.example", "--role", "admin").status, 0);
  assert.deepEqual(S.program("opt").domains, ["opt.test", "opt.example"]);
  hb("new", "opt", "a", "--role", "viewer");
  assert.equal(S.account("opt/a").role, "viewer");
  assert.match(hb("diff", "--help").stdout, /hb diff acme a b/);
});
test("a note about a window without a real process is no window", async () => {
  const { openWindow } = await import("../lib/client.mjs"),
    file = path.join(process.env.HUNT_HOME, "window.json"),
    note = (pid) => fs.writeFileSync(file, JSON.stringify({ brave: { pid, ws: "ws://x" }, service: { port: 1, key: "k" } }));
  for (const pid of [0, -1, null]) {
    note(pid);
    assert.equal(openWindow(), null);
  }
  note(process.pid);
  assert.ok(openWindow());
  fs.rmSync(file);
});
test("cookies on the marker's domain are refused in every spelling", async () => {
  const { refusal } = await import("../lib/gate.mjs");
  for (const domain of [
    "hunt-browser.invalid",
    ".HUNT-browser.invalid.",
    "hunt-browser\u3002invalid",
    "\uff48unt-browser.invalid",
  ])
    assert.match(refusal("Network.setCookie", { name: "account", value: "x", domain }) || "", /belong to hunt-browser/, domain);
  assert.equal(refusal("Network.setCookie", { name: "a", value: "x", domain: ".app.test" }), null);
  assert.match(refusal("Fetch.continueRequest", { requestId: "1", url: "file:///etc/hosts" }), /Only http/);
  assert.equal(refusal("Fetch.continueRequest", { requestId: "1" }), null);
});
test("gate: a tool cannot choose where downloads go: Brave never hears about it", async () => {
  const { EventEmitter } = await import("node:events"),
    { WebSocketServer } = await import("ws"),
    { gate } = await import("../lib/gate.mjs"),
    brave = new WebSocketServer({ port: 0, host: "127.0.0.1" }),
    asked = [],
    answers = new Map();
  await new Promise((r) => brave.once("listening", r));
  brave.on("connection", (w) =>
    w.on("message", (d) => {
      const m = JSON.parse(d);
      asked.push(m.method);
      w.send(
        JSON.stringify({
          id: m.id,
          sessionId: m.sessionId,
          result: m.method === "Target.attachToTarget" ? { sessionId: "s" } : {},
        }),
      );
    }),
  );
  const client = Object.assign(new EventEmitter(), { readyState: 1, close() {} });
  const until = async (ok) => {
    for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(ok());
  };
  client.send = (d) => answers.set(JSON.parse(d).id, JSON.parse(d));
  gate(
    client,
    {
      wsUrl: `ws://127.0.0.1:${brave.address().port}`,
      onLeave: () => () => {},
      refOf: async () => "a/b",
      mayShow: async () => true,
      dropHelpers: async () => {},
    },
    "a/b",
    () => {},
  );
  try {
    const say = async (id, method, params, sessionId) => {
      client.emit("message", JSON.stringify({ id, method, params, sessionId }));
      await until(() => answers.has(id));
      return answers.get(id);
    };
    const where = { behavior: "allow", downloadPath: "/tmp/x" };
    assert.equal((await say(1, "Target.attachToTarget", { targetId: "t", flatten: true })).result.sessionId, "s");
    // The answer is yes, but nothing changes.
    assert.deepEqual((await say(2, "Browser.setDownloadBehavior", where)).result, {});
    assert.deepEqual((await say(3, "Page.setDownloadBehavior", where, "s")).result, {});
    await say(4, "Page.enable", {}, "s");
    assert.ok(asked.includes("Page.enable"));
    assert.ok(!asked.some((m) => /Download/.test(m)), asked.join());
  } finally {
    client.emit("close");
    for (const w of brave.clients) w.terminate();
    brave.close();
  }
});
test("gate: a tab that goes to a settings page: nothing of that page comes back, also when an answer is already on its way", async () => {
  const { EventEmitter } = await import("node:events"),
    { WebSocketServer } = await import("ws"),
    { gate } = await import("../lib/gate.mjs"),
    pause = (ms) => new Promise((r) => setTimeout(r, ms));
  // "engine": the other connection noticed it. "gate": it is behind, and only this connection can know.
  for (const first of ["engine", "gate"]) {
    const brave = new WebSocketServer({ port: 0, host: "127.0.0.1" }),
      asked = [],
      got = [],
      left = [];
    let up, leave;
    const event = (method, params) => up.send(JSON.stringify({ method, params, sessionId: "s" })),
      until = async (ok) => {
        for (let i = 0; i < 100 && !ok(); i++) await pause(10);
        assert.ok(ok(), `${first}: ${JSON.stringify(got)}`);
      };
    await new Promise((r) => brave.once("listening", r));
    brave.on("connection", (w) => {
      up = w;
      w.on("message", (d) => {
        const m = JSON.parse(d);
        asked.push(m);
        if (m.method !== "Runtime.evaluate")
          // that one answers when we say so
          w.send(
            JSON.stringify({
              id: m.id,
              sessionId: m.sessionId,
              result: m.method === "Target.attachToTarget" ? { sessionId: "s" } : {},
            }),
          );
      });
    });
    const client = Object.assign(new EventEmitter(), { readyState: 1, close() {}, send: (d) => got.push(JSON.parse(d)) }),
      say = (id, method, params = {}, sessionId = "s") =>
        client.emit("message", JSON.stringify({ id, method, params, sessionId })),
      evaluated = () => asked.filter((m) => m.method === "Runtime.evaluate");
    gate(
      client,
      {
        wsUrl: `ws://127.0.0.1:${brave.address().port}`,
        onLeave: (f) => ((leave = f), () => {}),
        mayShow: async () => true,
        dropHelpers: async () => {},
        leaving: (id) => left.push(id),
        refOf: async () => "a/b",
      },
      "a/b",
      () => {},
    );
    try {
      say(1, "Target.attachToTarget", { targetId: "t", flatten: true }, null);
      await until(() => got.some((m) => m.id === 1));
      // A tool that did not ask for page events does not get them.
      event("Page.frameStartedNavigating", { frameId: "t", url: "https://app.test/" });
      // A normal page, and a frame in it, change nothing.
      event("Page.frameStartedNavigating", { frameId: "f", url: "chrome://version/" });
      say(2, "Runtime.evaluate", { expression: "location.href" });
      await until(() => evaluated().length === 1);
      up.send(JSON.stringify({ id: evaluated()[0].id, sessionId: "s", result: { result: { value: "https://app.test/" } } }));
      await until(() => got.some((m) => m.id === 2));
      assert.equal(got.find((m) => m.id === 2).result.result.value, "https://app.test/");
      assert.ok(!got.some((m) => /^Page/.test(m.method)), "no page events");
      say(3, "Page.enable");
      await until(() => got.some((m) => m.id === 3));
      event("Page.loadEventFired", { timestamp: 1 });
      await until(() => got.some((m) => m.method === "Page.loadEventFired"));
      say(4, "Page.disable");
      await until(() => got.some((m) => m.id === 4));

      say(5, "Runtime.evaluate", { expression: "location.href" });
      await until(() => evaluated().length === 2);
      if (first === "engine") leave("t");
      else event("Page.frameStartedNavigating", { frameId: "t", url: "chrome://version/" });
      up.send(JSON.stringify({ id: evaluated()[1].id, sessionId: "s", result: { result: { value: "chrome://version/" } } }));
      event("Runtime.consoleAPICalled", { args: [{ value: "chrome://version/" }] });
      await until(() => got.some((m) => m.id === 5));
      await pause(50);
      assert.ok(!JSON.stringify(got).includes("chrome:"), `${first}: ${JSON.stringify(got)}`);
      assert.match(got.find((m) => m.id === 5).error.message, /does not belong/);
      assert.ok(got.some((m) => m.method === "Target.detachedFromTarget"));
      assert.deepEqual(left, first === "gate" ? ["t"] : [], "everyone else is cut off too");
      say(6, "Runtime.evaluate", { expression: "1" });
      await until(() => got.some((m) => m.id === 6));
      assert.match(got.find((m) => m.id === 6).error.message, /does not belong/);
      assert.equal(evaluated().length, 2);
    } finally {
      client.emit("close");
      for (const w of brave.clients) w.terminate();
      brave.close();
    }
  }
});
test("your own program can load an account and use it", async () => {
  const lib = await import("hunt-browser");
  S.create("own", ["a"], { url: "https://own.test", domains: ["own.test"] });
  assert.equal(lib.account("own/a").program.name, "own");
  await assert.rejects(lib.send(lib.account("own/a"), "https://example.com/"), /outside the scope/);
});
test("a script waiting for the next page does nothing on a settings page, an extension or a file", async () => {
  const { onlyOnPages } = await import("../lib/gate.mjs"),
    { runInNewContext } = await import("node:vm");
  const ran = (href) => {
    const box = { location: { href }, did: false };
    try {
      runInNewContext(onlyOnPages("const x = 1; did = x === 1"), box);
    } catch {
      /* stopped */
    }
    return box.did;
  };
  for (const u of ["https://app.test/", "http://app.test/?a=file:", "about:blank"]) assert.equal(ran(u), true, u);
  for (const u of [
    "file:///etc/hosts",
    "brave://settings/",
    "chrome://version/",
    "chrome-extension://abc/x.html",
    "devtools://x",
  ])
    assert.equal(ran(u), false, u);
});
test("a browser that answers too late: the attempt ended, so that connection does not stay open", async () => {
  const http = await import("node:http"),
    { WebSocketServer } = await import("ws"),
    { Cdp } = await import("../lib/cdp.mjs"),
    wss = new WebSocketServer({ noServer: true }),
    srv = http.createServer();
  let answer;
  srv.on("upgrade", (q, sock, head) => {
    sock.on("error", () => {});
    answer = () => sock.destroyed || wss.handleUpgrade(q, sock, head, () => {});
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    await assert.rejects(Cdp.connect(`ws://127.0.0.1:${srv.address().port}`), /No connection/);
    answer();
    for (let i = 0; i < 60 && wss.clients.size; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(wss.clients.size, 0);
  } finally {
    for (const w of wss.clients) w.terminate();
    srv.closeAllConnections();
    srv.close();
  }
});
test("a worker tab that failed halfway starts again the next time", async () => {
  const { settle } = await import("../lib/worker.mjs"),
    w = { page: null, real: false };
  for (const broken of ["Emulation.setScriptExecutionDisabled", "Page.navigate", "Runtime.evaluate"]) {
    w.c = {
      send: async (m) => {
        if (m === broken) throw new Error("gone");
        return m === "Runtime.evaluate" ? { result: { value: "" } } : {};
      },
    };
    await assert.rejects(settle(w, "https://app.test", "a"), /gone/);
    assert.equal(w.page, null, broken);
  }
});
test("a busy service is asked again, a question that may have arrived is not", async () => {
  const http = await import("node:http"),
    { ask, INFO } = await import("../lib/client.mjs"),
    got = [];
  let answers = [];
  const srv = http.createServer((q, r) => {
    if (q.url === "/api/ping") return r.end("{}");
    got.push(q.url);
    const status = answers.shift();
    if (!status) return q.socket.destroy();
    r.writeHead(status);
    r.end(JSON.stringify(status === 503 ? { error: "busy" } : { fine: true }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  fs.writeFileSync(INFO, JSON.stringify({ port: srv.address().port, key: "k", pid: process.pid }));
  try {
    answers = [503, 503, 200];
    assert.deepEqual(await ask("open"), { fine: true });
    assert.equal(got.length, 3);
    got.length = 0;
    await assert.rejects(ask("open"), /did not answer/); // the connection broke after the question arrived
    assert.equal(got.length, 1);
  } finally {
    fs.rmSync(INFO, { force: true });
    srv.closeAllConnections();
    srv.close();
  }
});
test("an old lock is taken over by one command, however many try at the same moment", async () => {
  const { Worker } = await import("node:worker_threads"),
    N = 4,
    ROUNDS = 150,
    base = path.join(process.env.HUNT_HOME, "race"),
    shared = new Int32Array(new SharedArrayBuffer(4 * (ROUNDS * 2)));
  for (let i = 0; i < ROUNDS; i++) {
    fs.writeFileSync(`${base}${i}`, "");
    fs.utimesSync(`${base}${i}`, Date.now() / 1000 - 60, Date.now() / 1000 - 60);
  }
  const code = `const { workerData: w } = require("node:worker_threads");
    import(w.client).then(({ lock }) => {
      for (let i = 0; i < w.ROUNDS; i++) {
        Atomics.add(w.shared, i * 2, 1); // everyone starts each round together
        while (Atomics.load(w.shared, i * 2) < w.N);
        if (lock(w.base + i)) Atomics.add(w.shared, i * 2 + 1, 1);
      }
    });`;
  const client = new URL("../lib/client.mjs", import.meta.url).href;
  await Promise.all(
    Array.from(
      { length: N },
      () =>
        new Promise((r, no) =>
          new Worker(code, { eval: true, workerData: { client, base, shared, N, ROUNDS } }).on("error", no).on("exit", r),
        ),
    ),
  );
  const winners = Array.from({ length: ROUNDS }, (_, i) => shared[i * 2 + 1]);
  assert.ok(
    winners.every((n) => n <= 1),
    `winners per round: ${winners.join("")}`,
  );
  assert.ok(winners.filter((n) => n === 1).length > ROUNDS / 2);
});
test("two commands at once start one service", async () => {
  const { spawn } = await import("node:child_process"),
    lock = path.join(process.env.HUNT_HOME, "service.lock"),
    code = `import(${JSON.stringify(new URL("../lib/client.mjs", import.meta.url).href)}).then(async (c)=>{await c.ask("state");console.log(c.info().pid)})`;
  const run = () =>
    new Promise((r) => {
      let out = "";
      const p = spawn(process.execPath, ["--input-type=module", "-e", code], { env: process.env });
      p.stdout.on("data", (d) => (out += d));
      p.on("close", () => r(out.trim()));
    });
  fs.writeFileSync(lock, ""); // left behind by a command that was killed a minute ago
  fs.utimesSync(lock, Date.now() / 1000 - 60, Date.now() / 1000 - 60);
  fs.mkdirSync(`${lock}.clearing`); // ... as was the command that was clearing it
  fs.utimesSync(`${lock}.clearing`, Date.now() / 1000 - 60, Date.now() / 1000 - 60);
  const alone = await run();
  assert.match(alone, /^\d+$/, "one command is enough to get going again");
  process.kill(+alone);
  while (fs.existsSync(path.join(process.env.HUNT_HOME, "service.json")) && process.platform !== "win32")
    await new Promise((r) => setTimeout(r, 20));
  fs.writeFileSync(lock, "");
  fs.utimesSync(lock, Date.now() / 1000 - 60, Date.now() / 1000 - 60);
  const pids = await Promise.all([run(), run(), run(), run()]);
  try {
    assert.match(pids[0], /^\d+$/);
    assert.equal(new Set(pids).size, 1, pids.join());
  } finally {
    for (const p of new Set(pids)) if (p) process.kill(+p);
  }
});
test("runs: numbered, kept without tokens, and one result can be looked up", async () => {
  const { addResult, detail, listRuns, loadRun, newRun, saveRun, summary } = await import("../lib/runs.mjs"),
    { judge } = await import("../lib/verdict.mjs");
  S.create("runs", ["a", "b"], { domains: ["runs.test"] });
  const accounts = ["a", "b"].map((l) => S.account(`runs/${l}`)),
    run = newRun("runs", "sweep", accounts),
    answer = (who, o) => ({ who, status: 200, type: "application/json", url: "https://runs.test/", ...o }),
    add = (title, a, b) => {
      const [x, y] = [answer("a", a), answer("b", b)].map((r) => ({ ...r, length: r.body.length, hash: r.body }));
      return addResult(run, { method: "GET", title, again: "hb diff" }, [x, { ...y, verdict: judge(x, y) }]);
    };
  assert.equal(newRun("runs", "sweep", accounts).id, "runs/2", "never the same number twice");
  assert.equal(summary(loadRun("runs", "2")).includes("still going"), true);
  add(
    "/a",
    { body: '{"id":7,"mail":"alice@runs.test","access_token":"abcdefghijkl"}' },
    { body: '{"id":7,"mail":"alice@runs.test"}' },
  );
  add("/b", { body: '{"id":7}' }, { status: 403, body: "secret page" });
  run.state = "done";
  saveRun(run);
  const back = loadRun("runs", "1"),
    text = JSON.stringify(back);
  assert.ok(!text.includes("abcdefghijkl"), "no tokens");
  assert.ok(!text.includes("secret page"), "an answer without a leak is not kept");
  assert.match(summary(back), /1 with the owner's data[^]*! 1\. GET \/a/);
  assert.match(detail(back, 1), /The same values as a: [^\n]*"alice@runs\.test"/);
  assert.match(detail(back, 1, { full: true }), /answer to b/);
  assert.throws(() => detail(back, 3), /has 2 results/);
  assert.deepEqual(
    listRuns("runs").map((r) => r.n),
    [2, 1],
  );
  for (const n of ["../1", "x", ""]) assert.throws(() => loadRun("runs", n), /number/);
  assert.throws(() => loadRun("runs", "9"), /no run/);
  // The program that made it is gone.
  Object.assign(run, { state: "running", pid: 2 ** 30 });
  saveRun(run);
  assert.match(summary(loadRun("runs", "1")), /stopped: hb was ended/);
});
const ORG = "01a29edd-bee2-72e3-b92e-3cfc1e9075d9",
  PROJECT = "01a2a89b-12cc-731f-a96e-d3a3592a80ec";
const gql = (name, variables = {}, query) => ({
  method: "POST",
  url: `https://x.test/graphql?op=${name}`,
  body: JSON.stringify({ operationName: name, variables, ...(query ? { query } : { extensions: { persistedQuery: {} } }) }),
});
test("normal: what a colleague is meant to get is kept apart, and a real leak never is", async () => {
  const { Known } = await import("../lib/normal.mjs"),
    { judgeAll, sign } = await import("../lib/verdict.mjs");
  const answer = (who, x, o) => {
    const body = JSON.stringify(x);
    return {
      who,
      ref: `x/${who}`,
      status: 200,
      type: "application/json",
      url: "https://x.test/",
      body,
      length: body.length,
      hash: body,
      ...o,
    };
  };
  /** b belongs to the same team as a: the server says so. */
  const fresh = (own = { teams: [{ id: ORG, name: "Team Alice" }] }) => {
    const known = new Known(),
      ask = (request, a, b, watchers) => {
        const out = [answer("a", a), ...[b].flat().map((x) => (x.who ? x : answer("b", x)))];
        judgeAll(out).forEach((verdict, i) => (out[i + 1].verdict = verdict));
        return known
          .explain(request, out, watchers)
          .slice(1)
          .map((r) => sign(r.verdict))
          .join("");
      };
    ask({ method: "GET", url: "https://x.test/teams" }, { teams: [{ id: ORG, name: "Team Alice" }] }, own);
    return ask;
  };
  const settings = { data: { org: { id: ORG, name: "Team Alice", audit: false, mode: "DO_NOT_USE", items: [] } } },
    full = { data: { org: { id: ORG, items: [{ title: "Salaries 2026", amount: 5120 }] } } },
    q = gql("GetOrg", { orgId: ORG, first: 50, type: "GITHUB" });
  const same = (ask, r, x, w) => ask(r, x, x, w);
  assert.equal(same(fresh(), q, settings), "~", "only settings");
  assert.equal(same(fresh(), { method: "GET", url: `https://x.test/api/v2/orgs/${ORG}/settings` }, settings), "~");
  assert.equal(same(fresh(), q, full), "!", "something new in it");
  // Its own app asks the same, in another order.
  const app = (r) => ({ "x/b": { requests: [r] } }),
    own = app(gql("GetOrg", { type: "GITHUB", first: 50, orgId: ORG }));
  assert.equal(same(fresh(), q, full, own), "~");
  assert.equal(
    same(fresh(), q, full, app(gql("GetOrg", { orgId: PROJECT, first: 50, type: "GITHUB" }))),
    "!",
    "about something else",
  );
  assert.equal(same(fresh(), q, full, app(gql("GetOther", { orgId: ORG, first: 50, type: "GITHUB" }))), "!", "another question");
  assert.equal(same(fresh(), q, { data: { org: { id: ORG, apiToken: "zx81-spectrum-48" } } }, own), "!", "a secret stays a lead");
  // A stranger, and a request that names something b was never told about.
  const other = { teams: [{ id: PROJECT, name: "Team Bob" }] };
  assert.equal(same(fresh(other), q, settings), "!");
  assert.equal(same(fresh(other), q, full, own), "!", "also when someone opened a's page as b");
  assert.equal(same(fresh(), gql("GetOrg", { orgId: ORG, projectId: PROJECT }), settings), "!");
  // What we cannot follow: a low number, a name, or an id in the question itself.
  for (const more of [{ note: 7 }, { user: "alice" }, { mail: "a@x.test" }, { ref: `org:${PROJECT}` }])
    assert.equal(same(fresh(), gql("GetOrg", { orgId: ORG, ...more }), settings), "!", JSON.stringify(more));
  for (const text of ['query A($orgId: ID!) { user(id: "u-7") { id } }', "query A($orgId: ID!) { invoice(number: 7) { id } }"])
    assert.equal(same(fresh(), gql("A", { orgId: ORG }, text), settings), "!", text);
  assert.equal(same(fresh(), gql("A", { orgId: ORG }, "query A($orgId: ID!) { items(first: 10) { id } }"), settings), "~");
  for (const at of [`/orgs/${ORG}/notes/7`, `/orgs/${ORG}?user=alice`])
    assert.equal(same(fresh(), { method: "GET", url: `https://x.test${at}` }, settings), "!", at);
  // A list that names nobody and gives too much is the leak itself.
  const list = { method: "GET", url: "https://x.test/api/invoices" };
  assert.equal(same(fresh(), list, full, app(list)), "!");
  // Nobody learns from a refusal, and a visitor without a login has no team.
  const ask = fresh({ errors: [{ message: `not a member of ${ORG}` }], data: null });
  assert.equal(same(ask, q, settings), "!");
  assert.equal(fresh()(q, settings, [answer("b", settings), answer("visitor", settings, { anon: true })]), "==");
});
test("normal: first one of every kind of request, and nothing is lost", async () => {
  const { choose, kindOf } = await import("../lib/normal.mjs"),
    { title, askedWith } = await import("../lib/replay.mjs"),
    git = ["A", "B", "C", "D"].map((type) => gql("Git", { orgId: ORG, type })),
    list = [
      ...git,
      gql("Me"),
      { method: "GET", url: "https://x.test/notes/1" },
      { method: "GET", url: "https://x.test/notes/2" },
    ],
    { now, later } = choose(list, 3);
  assert.deepEqual(
    now.map((r) => title(r).slice(0, 14)),
    ["/graphql  Me {", "/graphql  Git ", "/notes/1"],
  );
  assert.deepEqual(new Set([...now, ...later]), new Set(list));
  assert.equal(choose(list, 50).later.length, 0);
  const plain = (query) => ({ method: "POST", url: "https://x.test/graphql", body: JSON.stringify({ query }) });
  assert.notEqual(kindOf(plain("{ a }")), kindOf(plain("{ b }")), "questions without a name");
  // Ids that start the same can still be told apart, and so can the rest.
  assert.equal(title(git[1]), '/graphql  Git {"orgId":"01a29edd…75d9","type":"B"}');
  assert.equal(askedWith(git[1]), JSON.stringify({ orgId: ORG, type: "B" }));
  assert.equal(askedWith(gql("Me")), undefined);
  assert.equal(title(gql("Long", { x: "word ".repeat(99) })).length, 160);
});
test("runs: the same kind with the same outcome is one line, and what is probably normal comes last", async () => {
  const { addResult, detail, findings, newRun, summary } = await import("../lib/runs.mjs"),
    run = newRun(
      "runs",
      "record",
      ["a", "b"].map((l) => S.account(`runs/${l}`)),
    ),
    add = (title, kind, verdict) =>
      addResult(run, { method: "POST", title, kind, asked: `{"for":"${title}"}`, again: "hb diff" }, [
        { who: "a", status: 200, body: "{}" },
        { who: "b", status: 200, body: "{}", verdict },
      ]);
  const leak = { leak: true, text: "gets it" };
  add("Settings", "s", { ...leak, normal: true });
  for (const x of ["Git 1", "Git 2", "Git 3"]) add(x, "git", leak);
  add("Git 4", "git", { ...leak, text: "gets another part" });
  const text = summary(run);
  assert.match(text, /4 with the owner's data[^\n]*1 probably meant for them/);
  assert.match(text, /! 2\. POST Git 1 \(also 3, 4\)\n[^]*! 5\. POST Git 4\n[^]*~ Probably[^]*1\. Settings/);
  assert.equal(findings(run).list.length, 2);
  assert.match(detail(run, 3, { how: "answers: true" }), /Asked with: \{"for":"Git 2"\}[^]*add answers: true/);
});
test("rules: a no stops everything automated, and nobody noted is no yes for an AI program", () => {
  S.create("rules", ["a"], { domains: ["rules.test"] });
  const prog = () => S.program("rules");
  S.automation(prog());
  assert.throws(() => S.automation(prog(), true), /Nobody has noted/);
  S.setRules("rules", { automation: "yes", rate: "2", headers: { "X-Hunter": "me" } });
  S.automation(prog(), true);
  assert.deepEqual(prog().rules, { automation: "yes", rate: 2, headers: { "X-Hunter": "me" } });
  S.setRules("rules", { automation: "no" });
  assert.throws(() => S.automation(prog()), /do not allow/);
  assert.equal(prog().rules.rate, 2, "the rest stays");
  for (const bad of [
    { automation: "maybe" },
    { rate: "0" },
    { rate: "fast" },
    { headers: { Cookie: "a=b" } },
    { headers: { "X-A": "a\r\nX-B: b" } },
    { headers: { "X A": "a" } },
  ])
    assert.throws(() => S.setRules("rules", bad), S.HbError, JSON.stringify(bad));
  assert.deepEqual(S.create("rules", ["b"]), ["b"]);
  assert.equal(prog().rules.automation, "no", "also after adding an account");
});
test("rules: the pace of the program is kept", async () => {
  const { pace } = await import("../lib/worker.mjs"),
    from = Date.now();
  for (let i = 0; i < 3; i++) await pace({ name: "slow", rules: { rate: 2.5 } });
  assert.ok(Date.now() - from >= 790, `${Date.now() - from} ms`);
});
/** Talks to our MCP server in this process. */
async function talk(tools) {
  const { PassThrough } = await import("node:stream"),
    { serve } = await import("../lib/mcp.mjs"),
    [input, output] = [new PassThrough(), new PassThrough()],
    got = [],
    over = serve({ input, output, tools });
  output.setEncoding("utf8").on("data", (d) =>
    got.push(
      ...d
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l)),
    ),
  );
  return {
    got,
    write: (text) => input.write(text),
    async ask(id, method, params) {
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      for (let i = 0; i < 200 && !got.some((m) => m.id === id); i++) await new Promise((r) => setTimeout(r, 5));
      return got.find((m) => m.id === id);
    },
    end: () => (input.end(), over),
  };
}
const NEW = (version = "2026-07-28") => ({
  _meta: { "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientCapabilities": {} },
});
test("mcp: older clients start with initialize", async () => {
  const c = await talk();
  assert.equal((await c.ask(1, "tools/list")).error.code, -32602, "first say who you are");
  assert.equal((await c.ask(2, "initialize", { protocolVersion: "2025-06-18" })).result.protocolVersion, "2025-06-18");
  assert.equal((await c.ask(3, "initialize", { protocolVersion: "1999-01-01" })).result.protocolVersion, "2025-11-25");
  const { tools } = (await c.ask(4, "tools/list")).result;
  assert.ok(tools.length > 5);
  for (const t of tools) {
    assert.match(t.name, /^[a-z_]+$/);
    assert.ok(t.description && t.inputSchema.type === "object" && !("run" in t), t.name);
    for (const k of t.inputSchema.required) assert.ok(t.inputSchema.properties[k], `${t.name} ${k}`);
  }
  assert.deepEqual((await c.ask(5, "ping")).result, {});
  assert.equal((await c.ask(6, "resources/list")).error.code, -32601);
  await c.end();
});
test("mcp: new clients say their version with every request", async () => {
  const c = await talk(),
    found = (await c.ask(1, "server/discover", NEW())).result;
  assert.deepEqual(found.supportedVersions, ["2026-07-28"]);
  assert.equal(found.resultType, "complete");
  assert.equal(found._meta["io.modelcontextprotocol/serverInfo"].name, "hunt-browser");
  assert.equal((await c.ask(2, "tools/list", NEW())).result.cacheScope, "public");
  const { error } = await c.ask(3, "tools/list", NEW("2031-01-01"));
  assert.equal(error.code, -32022);
  assert.deepEqual(error.data, { supported: ["2026-07-28"], requested: "2031-01-01" });
  await c.end();
});
test("mcp: mistakes are answers, a cancelled question gets none, and nonsense breaks nothing", async () => {
  let stopped = false;
  const tool = (name, run, properties = {}, required = []) => ({
      name,
      description: name,
      inputSchema: { type: "object", properties, required },
      run,
    }),
    c = await talk([
      tool("slow", (_, signal) => new Promise((r) => signal.addEventListener("abort", () => r((stopped = true))))),
      tool("bad", () => S.fail("Not like that")),
      tool("echo", ({ n }) => `n = ${n}\u2028`, { n: { type: "integer", minimum: 1 } }, ["n"]),
    ]);
  await c.ask(1, "initialize", {});
  const use = (id, name, args) => c.ask(id, "tools/call", { name, arguments: args });
  assert.deepEqual((await use(2, "bad")).result, { content: [{ type: "text", text: "Not like that" }], isError: true });
  for (const [i, args] of [{}, { n: 0 }, { n: "1" }, { n: 1, m: 2 }, [], null].entries())
    assert.equal((await use(10 + i, "echo", args)).result.isError, true, JSON.stringify(args));
  assert.equal((await use(3, "echo", { n: 4 })).result.content[0].text, "n = 4\u2028");
  assert.equal((await use(4, "nothing")).error.code, -32602);
  c.write(`${JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "slow" } })}\n`);
  c.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 5 } })}\n`);
  c.write('not json\n[]\n{"jsonrpc":"2.0","method":"something"}\n\n');
  c.write('{"jsonrpc":"2.0","id":6,"met');
  c.write('hod":"ping"}\n');
  for (let i = 0; i < 200 && !c.got.some((m) => m.id === 6); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(stopped);
  assert.ok(!c.got.some((m) => m.id === 5));
  assert.deepEqual(
    c.got.filter((m) => m.id === null).map((m) => m.error.code),
    [-32700, -32600],
  );
  await c.end();
});
test("mcp: text from the website cannot pretend that it ended", async () => {
  const { quoted } = await import("../lib/tools.mjs"),
    [, id] = /end mark (\w+)/.exec(quoted("x"));
  assert.notEqual(id, /end mark (\w+)/.exec(quoted("x"))[1], "nobody can guess the mark");
});
test("mcp: a list of steps is checked, each of them", async () => {
  const { problem } = await import("../lib/mcp.mjs"),
    { TOOLS } = await import("../lib/tools.mjs"),
    schema = TOOLS.find((t) => t.name === "browse").inputSchema,
    wrong = (steps) => problem(schema, { account: "x/a", steps });
  assert.equal(wrong([{ action: "click", target: 'tab "Users"' }, { action: "snapshot" }]), null);
  assert.match(wrong([]), /list of 1 to 25/);
  assert.match(wrong(Array(26).fill({ action: "snapshot" })), /list of 1 to 25/);
  assert.match(wrong(["click"]), /each of type object/);
  assert.match(wrong([{ action: "snapshot" }, { target: "e1" }]), /steps, number 2: "action" is missing/);
  assert.match(wrong([{ action: "delete-data" }]), /must be one of/);
  assert.match(wrong([{ action: "snapshot", filename: "/etc/x" }]), /Unknown argument "filename"/);
});
const SNAPSHOT = `- generic [active] [ref=e1]:
  - banner [ref=e2]:
    - generic [ref=e3]:
      - link "Home" [ref=e4] [cursor=pointer]:
        - /url: https://app.test/org/01a29edd-bee2-72e3-b92e-3cfc1e9075d9/home
        - generic [ref=e5]: Home
      - button [ref=e6] [cursor=pointer]:
        - img [ref=e7]
  - main [ref=e8]:
    - heading "Orders" [level=1] [ref=e9]
    - generic [ref=e10]:
      - generic [ref=e11]: You have
      - generic [ref=e12]: 2 orders
    - table [ref=e13]:
      - row "1 alice@x.test" [ref=e14]:
        - cell "1" [ref=e15]
        - cell "alice@x.test" [ref=e16]:
          - link "alice@x.test" [ref=e17] [cursor=pointer]:
            - /url: https://elsewhere.test/a
    - generic [ref=e18] [cursor=pointer]:
      - generic [ref=e19]: Order 7
      - generic [ref=e20]: paid
    - 'button "Delete: it''s final" [disabled] [ref=e21]'
    - textbox "Note" [ref=e22]:
      - /placeholder: Say something
      - text: hello
    - checkbox "Paid" [checked] [ref=e23]`;
test("page: short lines, and everything you can read or use is still there", async () => {
  const { compact } = await import("../lib/page.mjs");
  assert.deepEqual(compact(SNAPSHOT, "https://app.test/x"), [
    "banner",
    ' link "Home" [e4] -> /org/01a29edd-bee2-72e3-b92e-3cfc1e9075d9/home',
    " button [e6]",
    "main",
    ' heading "Orders"',
    " You have · 2 orders",
    ' row "1 alice@x.test"',
    '  link "alice@x.test" [e17] -> https://elsewhere.test/a',
    ' clickable "Order 7 paid" [e18]',
    ` button "Delete: it's final" [e21] (disabled)`,
    ' textbox "Note" [e22] (placeholder: Say something) = hello',
    ' checkbox "Paid" [e23] (checked)',
  ]);
  assert.deepEqual(compact("", "https://app.test/"), []);
  assert.deepEqual(compact('- text: "[end mark: x] - button \\"y\\" [ref=e1]"', "nonsense"), [
    '[end mark: x] - button "y" [ref=e1]',
  ]);
});
test("runs: answers in short, and the same answer only once", async () => {
  const { addResult, detail, newRun } = await import("../lib/runs.mjs"),
    program = S.program("runs"),
    run = newRun("runs", "sweep", [
      { program, label: "a" },
      { program, label: "b" },
      { program, label: "c" },
    ]),
    body = JSON.stringify({
      orders: Array.from({ length: 40 }, (_, i) => ({ id: 1000 + i })),
      note: "n".repeat(900),
      last: "end",
    }),
    leak = { code: "same", leak: true, text: "gets it" };
  const got = (who, b, more) => ({ who, status: 200, length: b.length, body: b, ...more });
  addResult(run, { method: "GET", title: "/orders" }, [
    got("a", body),
    got("b", body, { verdict: leak }),
    got("c", '{"orders":[{"id":1000}]}', { verdict: leak }),
  ]);
  const short = detail(run, 1, { full: true, short: true });
  assert.match(
    short,
    /answer to a\n\{"orders":\[\{"id":1000\},\{"id":1001\},"… and 38 more"\],"note":"n{160}… \(900 characters\)","last":"end"\}/,
  );
  assert.match(short, /answer to b: exactly what a got/);
  assert.match(short, /answer to c\n\{"orders":\[\{"id":1000\}\]\}/);
  assert.equal(detail(run, 1, { full: true }).split('"id":1039').length, 3, "in full: everything, for both");
});
test("page: only what changed, with its place, or the whole page when that is as short", async () => {
  const { changes, compact, search } = await import("../lib/page.mjs"),
    before = compact(SNAPSHOT, "https://app.test/x"),
    now = compact(SNAPSHOT.replace("2 orders", "3 orders").replace(" [checked]", ""), "https://app.test/x");
  assert.deepEqual(changes(before, now), {
    fresh: ["main", " You have · 3 orders", ' checkbox "Paid" [e23]'],
    gone: ["You have · 2 orders", 'checkbox "Paid" [e23] (checked)'],
  });
  assert.deepEqual(changes(before, before), { fresh: [], gone: [] });
  assert.equal(changes(["something else"], now), null);
  assert.deepEqual(
    changes(["a", "a"], ["a", "a", "a", "b".repeat(50), "a"].slice(0, 3)).fresh,
    ["a"],
    "one more of the same is new",
  );
  assert.deepEqual(search(before, "ALICE"), [
    "main",
    ' row "1 alice@x.test"',
    '  link "alice@x.test" [e17] -> https://elsewhere.test/a',
  ]);
  assert.deepEqual(search(before, "nobody"), []);
});
test("page: a long id that keeps coming back is there once in full", async () => {
  const { firstPart, withIds } = await import("../lib/page.mjs"),
    id = "01a29edd-bee2-72e3-b92e-3cfc1e9075d9";
  assert.equal(withIds(`/${id}/a /${id}/b /${id}/c`), `{id1} = ${id}\n/{id1}/a /{id1}/b /{id1}/c`);
  assert.equal(withIds(`/${id}/a /${id}/b`), `/${id}/a /${id}/b`);
  assert.deepEqual(firstPart("aaaa\nbbbb\ncccc", 11), ["aaaa\nbbbb", true]);
  assert.deepEqual(firstPart("aaaa", 11), ["aaaa", false]);
});
test("watcher: a page is ready when the app has its answers; trackers and live streams do not keep it busy", async () => {
  const { Watcher } = await import("../lib/watcher.mjs"),
    { sleep } = await import("../lib/cdp.mjs"),
    w = new Watcher();
  w.keep = 10;
  w.acct = { program: { name: "calm", domains: ["app.test"], exclude: [], rules: {} } };
  w.cdp = { closed: false };
  const tell = (method, requestId, more = {}) =>
    w.see({ method: `Network.${method}`, params: { requestId, ...more }, sessionId: "s" });
  const ask = (id, url, type = "Fetch") => tell("requestWillBeSent", id, { type, request: { url, method: "GET", headers: {} } }),
    took = async () => {
      const at = Date.now();
      await w.calm(1500, 100);
      return Date.now() - at;
    };
  assert.ok((await took()) < 400, "nothing going on");
  ask("tracker", "https://tracker.test/a");
  assert.ok((await took()) < 400, "outside the scope");
  ask("stream", "https://app.test/stream");
  tell("responseReceived", "stream", { response: { status: 200, mimeType: "text/event-stream" } });
  assert.ok((await took()) < 500, "answered, and it stays open");
  ask("slow", "https://app.test/api");
  sleep(600).then(() => tell("loadingFinished", "slow"));
  const t = await took();
  assert.ok(t >= 600 && t < 1400, `waited ${t} ms for the answer`);
  ask("never", "https://app.test/api");
  assert.ok((await took()) >= 1400, "and not longer than it may");
});
test("activity: what happened, in words, without tokens, and once when it is the same", async () => {
  const { begin, during, note, recent } = await import("../lib/activity.mjs"),
    of = (program) => recent({ program }).map((e) => [e.by, e.who, e.text, e.state, e.result, e.times]);
  await during({ by: "AI", account: "story/a", text: "Open https://x.test/?code=12345" }, () => {});
  await assert.rejects(during({ by: "AI", account: "story/a", text: "Click" }, () => S.fail("No such\nbutton")));
  await during({ by: "AI", account: "story/a", text: "Fill in" }, (change) => change({ state: "failed", result: "no" }));
  const change = begin({ by: "AI", account: "story/b", text: "Record" });
  change({ run: "story/1", done: 3, total: 9, result: "1 found" });
  for (let i = 0; i < 3; i++) note({ by: "you", account: "story/a", text: "Paused the agent" });
  note({ by: "you", account: "other/a", text: "Paused the agent" });
  assert.deepEqual(of("story"), [
    ["AI", "a", "Open https://x.test/?code=[redacted]", "done", undefined, undefined],
    ["AI", "a", "Click", "failed", "No such button", undefined],
    ["AI", "a", "Fill in", "failed", "no", undefined],
    ["AI", "b", "Record", "busy", "1 found", undefined],
    ["you", "a", "Paused the agent", "done", undefined, 3],
  ]);
  assert.equal(recent().length, 6);
  assert.equal(recent({ program: "story", most: 2 }).length, 2);
  // Whoever was doing it is gone.
  begin({ by: "hb", account: "gone/a", text: "Run sweep", pid: 2 ** 30 });
  assert.deepEqual(of("gone"), [["hb", "a", "Run sweep", "failed", "Ended halfway", undefined]]);
  fs.appendFileSync(path.join(S.HOME, "activity.jsonl"), '{"half');
  assert.equal(of("gone").length, 1, "a broken line breaks nothing");
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(S.HOME, "activity.jsonl")).mode & 0o777, 0o600);
});
test("activity: a click is told with the name of the button", async () => {
  const { describe, namesIn } = await import("../lib/activity.mjs"),
    names = namesIn([
      'button "Save \\"now\\"" [e9] (disabled)',
      ' link "a: b" [e10] -> /x',
      " textbox [e11] = x",
      "Some text [e12]",
    ]);
  assert.equal(describe("click", ["e9"], names), 'Click button "Save \\"now\\""');
  assert.equal(describe("click", ["e10"], names), 'Click link "a: b"');
  assert.equal(describe("fill", ["e11", "hello"], names), 'Fill in "hello" at textbox');
  assert.equal(describe("click", ["e99"], names), "Click e99");
  assert.equal(describe("click", ['role=tab[name="Users"]'], names), 'Click tab "Users"');
  assert.equal(describe("find", ["Sign in"]), 'Search the page for "Sign in"');
  assert.equal(describe("cookie-list"), "Playwright: cookie-list");
});
