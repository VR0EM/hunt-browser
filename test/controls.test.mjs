// Experiments that go wrong, stop halfway or prove nothing: none of those may look like a result.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { app, ask, example, go, HOME, login, plan, R, report, S, sleep, streams, X } from "./experiment-setup.mjs";

test("report: a table, controls, and no secrets", async () => {
  app.leaky = true;
  const x = plan(streams.fetch);
  x.steps = x.steps.map((s, i) => (i ? s : { ...s, note: "before anything changed" }));
  const r = await go({ ...x, title: "Does you@example.com leak?", object: "project ?token=abcdef123" }),
    md = report(r);
  assert.match(md, /\n1\. .*\(before anything changed\)\n/);
  assert.match(md, /\| \*\*data delivered\*\* \|/);
  assert.match(md, /## Controls\n\n- Passed: Session check before, A and C logged in/);
  assert.match(md, /11\. C: watch the stream for `MARK2-/);
  for (const s of ["you@example.com", "abcdef123", "sid="]) assert.ok(!md.includes(s), s);
});
test("a session check that cannot see the difference: invalid, nothing changed", async () => {
  const before = app.project.text;
  const r = await go({ ...plan(streams.fetch), session: "GET /api/always" });
  assert.equal(r.verdict, "invalid");
  assert.equal(app.project.text, before);
  assert.match(r.timeline[0].result, /same answer as without a login/);
});
test("logged out halfway: invalid, not closed", async () => {
  app.leaky = false;
  app.project.members = new Set(["alice", "bob", "carol"]);
  let n = 0;
  const r = await X.run(X.check(plan(streams.fetch)), {
    onEvent: (e) => {
      if (e.write && ++n === 3) app.dropOnWrite = true;
      if (e.action.startsWith("Listened")) for (const k of Object.keys(app.sess)) delete app.sess[k];
    },
  });
  assert.equal(r.verdict, "invalid", JSON.stringify(r.timeline.map((e) => [e.as, e.action, e.result])));
  assert.match(r.problems.join(), /no valid session at the end/);
  await login("a");
  await login("c");
});
test("access was never removed: a lead on the normal request, not a false stream proof", async () => {
  app.leaky = true;
  const x = plan(streams.fetch);
  const r = await go({
    ...x,
    steps: x.steps.map((s) =>
      s.request?.startsWith("DELETE")
        ? { ...s, request: "PUT /api/projects/1/members/c" }
        : s.within === 10
          ? { ...s, within: 1 }
          : s,
    ),
  });
  assert.match(r.leads[0], /still gets 200 on GET \/api\/projects\/1, which should be denied/);
  assert.ok(r.notes.some((n) => /No step showed/.test(n)));
});
/** Two steps by A, access removed, the same request by C. */
const denied = (request, more = {}, first = {}) => ({
  ...example,
  steps: [
    { as: "a", request, ...first },
    { as: "a", request: "DELETE /api/projects/1/members/c" },
    { as: "c", request, expect: "denied", ...more },
  ],
});
test("a request that redirects for everyone is no refusal", async () => {
  assert.equal((await go(denied("GET /api/moved"))).verdict, "closed");
  const x = denied("GET /api/moved");
  x.steps[1] = { as: "a", request: "PUT /api/projects/1/members/c" }; // access stays
  const r = await go(x);
  assert.equal(r.verdict, "lead", JSON.stringify(r.problems));
});
test("sent to the login page is a refusal, also when the request normally redirects", async () => {
  const r = await go(denied("GET /api/login-or-moved"));
  assert.equal(r.verdict, "closed", JSON.stringify([r.leads, r.problems]));
});
test("a refusal with status 200 counts when we know what is missing", async () => {
  const soft = () => denied("GET /api/soft", { lacks: "alice" }, { contains: "alice" });
  assert.equal((await go(soft())).verdict, "closed");
  const x = soft();
  x.steps[1] = { as: "a", request: "PUT /api/projects/1/members/c" };
  assert.equal((await go(x)).verdict, "lead");
});
test("a stream that ended before anything changed: invalid, not closed", async () => {
  app.leaky = true;
  const r = await go(plan(streams.fetch), {
    onEvent: (e) => {
      if (e.received && e.as === "c") app.dropStreams();
    },
  });
  assert.equal(r.verdict, "invalid", JSON.stringify(r.timeline.map((e) => [e.as, e.action, e.result])));
});
test("an app whose WebSocket is refused has no stream", async () => {
  app.project.members.delete("carol");
  const r = await R.visit(S.account("demo/c"), "/p?via=ws", { watch: "/socket", ms: 1500 });
  app.project.members.add("carol");
  assert.match(r.error || "", /opened no stream/);
});
test("a page that cannot open its tab leaves no connection behind", async () => {
  const { Cdp } = await import("../lib/cdp.mjs"),
    { send } = Cdp.prototype,
    used = new Set();
  Cdp.prototype.send = function (m, ...rest) {
    used.add(this);
    return m === "Target.createTarget" ? Promise.reject(new Error("no tab")) : send.call(this, m, ...rest);
  };
  try {
    await assert.rejects(R.visit(S.account("demo/a"), "/p?via=ws", { watch: "/socket" }), /no tab/);
  } finally {
    Cdp.prototype.send = send;
  }
  assert.ok(used.size);
  assert.ok([...used].every((c) => c.closed));
});
test("a stream that was refused never ended; one that comes back is live again", async () => {
  const c = S.account("demo/c");
  let ends = 0,
    lives = 0;
  const on = { onEnd: () => ends++, onLive: () => lives++ };
  app.project.members.delete("carol");
  await R.visit(c, "/p?via=ws", { watch: "/socket", ms: 800, ...on });
  app.project.members.add("carol");
  assert.deepEqual([ends, lives], [0, 0]);
  const v = await R.visit(c, "/p?via=es", { watch: "/events", ...on });
  app.dropStreams();
  for (let i = 0; i < 160 && lives < 2; i++) await sleep(50); // an EventSource tries again after a few seconds
  assert.deepEqual([ends, lives], [1, 2]);
  await v.close();
});
test("requests as the same account can run side by side", async () => {
  const a = S.account("demo/a"),
    all = await Promise.all(["/api/me", "/api/always", "/api/projects/1", "/api/soft"].map((u) => R.send(a, u)));
  assert.deepEqual(
    all.map((r) => new URL(r.url).pathname),
    ["/api/me", "/api/always", "/api/projects/1", "/api/soft"],
  );
  assert.match(all[0].body, /alice/);
  await assert.rejects(R.openStream(a, "/api/projects/1/events", { method: "POST" }), /can change data/);
});
test("stopped halfway: access is given back", async () => {
  app.leaky = true;
  const c = new AbortController();
  const r = await go(plan(streams.fetch, 30), {
    signal: c.signal,
    onEvent: (e) => {
      if (e.step?.request?.startsWith("DELETE")) c.abort();
    },
  });
  assert.equal(r.verdict, "invalid");
  assert.ok(app.project.members.has("carol"));
  assert.ok(r.timeline.some((e) => e.kind === "cleanup" && e.ok));
});
test("scope holds for streams too", async () => {
  const a = S.account("demo/a");
  await assert.rejects(R.openStream(a, "wss://example.com/x", { socket: true }), /outside the scope/);
  await assert.rejects(R.openStream(a, "https://example.com/x"), /outside the scope/);
  await assert.rejects(R.visit(a, "https://example.com/x", { watch: "x" }), /outside the scope/);
});
test("command: the plan sends nothing, --go writes a report", async () => {
  const file = path.join(HOME, "x.json"),
    out = path.join(HOME, "out");
  fs.writeFileSync(file, JSON.stringify(plan(streams.fetch)));
  app.leaky = true;
  const hb = (...a) =>
    new Promise((r) => {
      const p = spawn(process.execPath, [path.join(import.meta.dirname, "../hb.mjs"), "experiment", file, ...a], {
        env: process.env,
      });
      let o = "";
      p.stdout.on("data", (d) => (o += d));
      p.stderr.on("data", (d) => (o += d));
      p.on("close", (code) => r({ code, o }));
    });
  const n = app.seen.length,
    p = await hb();
  assert.equal(p.code, 0, p.o);
  assert.equal(app.seen.length, n);
  assert.match(p.o, /should NOT receive/);
  const g = await hb("--go", "--out", out);
  assert.equal(g.code, 0, g.o);
  assert.match(g.o, /Lead: .*still received new data/);
  if (process.env.SHOW) console.log(`${p.o}\n${g.o}\n${fs.readFileSync(path.join(out, "report.md"), "utf8")}`);
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(out, "report.md")).mode & 0o777, 0o600);
});
test("no tabs are left behind", async () => {
  await R.done();
  await sleep(400);
  const s = await ask("state");
  assert.deepEqual(
    s.programs[0].accounts.map((a) => a.tabs <= 3),
    [true, true],
  );
});
