// The question that matters: does it find the bug, and does it stay quiet when there is none?
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { CI_ARGS, start } from "./fixture.mjs";
const HOME = (process.env.HUNT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "hb-exp-")));
process.env.HUNT_BRAVE_ARGS = JSON.stringify(CI_ARGS);
const S = await import("../lib/store.mjs"),
  B = await import("../lib/brave.mjs"),
  R = await import("../lib/index.mjs"),
  { sleep } = await import("../lib/cdp.mjs"),
  X = await import("../lib/experiment.mjs"),
  { report } = await import("../lib/report.mjs"),
  { ask } = await import("../lib/client.mjs");
const example = (await import("../examples/access-removed.mjs")).default,
  app = await start();
const login = async (l) => {
  await ask("open", { ref: `demo/${l}`, url: `${app.url}/login?user=${l}` });
  await sleep(300);
};
/** The example with other streams and a shorter wait. */
const plan = (stream, within = 3) => ({
  ...example,
  steps: example.steps.map((s) => (s.stream && s.as === "c" ? { as: "c", ...stream } : s.mustNotReceive ? { ...s, within } : s)),
});
const go = async (x, opt) => {
  app.project.members = new Set(["alice", "bob", "carol"]);
  app.dropOnWrite = false;
  return X.run(X.check(x), opt);
};
const streams = {
  fetch: { stream: "/api/projects/1/events" },
  socket: { socket: "/socket" },
  "page with fetch": { visit: "/p?via=fetch", watch: "/events" },
  "page with EventSource": { visit: "/p?via=es", watch: "/events" },
  "page with WebSocket": { visit: "/p?via=ws", watch: "/socket" },
};

test.before(async () => {
  S.create("demo", ["a", "c"], { url: app.url, domains: ["127.0.0.1"] });
  await login("a");
  await login("c");
});
test.after(async () => {
  await R.done();
  await ask("quit");
  app.stop();
  for (let i = 0; i < 50 && B.pid(); i++) await sleep(100);
  fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 5 });
  setTimeout(() => process.exit(), 500).unref();
});

for (const [name, stream] of Object.entries(streams)) {
  test(`with the bug: a lead (${name})`, async () => {
    app.leaky = true;
    const r = await go(plan(stream));
    assert.equal(r.verdict, "lead", JSON.stringify([r.problems, r.timeline.map((e) => [e.as, e.action, e.result])]));
    assert.match(r.leads.join(), /C still received new data, \d+\.\d s after a normal request was denied/);
    const at = (f) => r.timeline.find(f).at,
      denied = at((e) => e.expect === "denied"),
      sent = r.timeline.filter((e) => e.write).at(-1).at,
      got = at((e) => e.received && !e.ok);
    assert.ok(denied < sent && sent <= got, "denied, then sent, then received");
    assert.ok(app.project.members.has("carol"), "cleanup gave access back");
  });
  test(`without the bug: closed (${name})`, async () => {
    app.leaky = false;
    const r = await go(plan(stream));
    assert.equal(r.verdict, "closed", JSON.stringify([r.problems, r.leads]));
    assert.deepEqual(r.leads, []);
    assert.ok(!r.notes.some((n) => /Nobody else/.test(n)));
  });
}
test("report: a table, controls, and no secrets", async () => {
  app.leaky = true;
  const r = await go({ ...plan(streams.fetch), title: "Does you@example.com leak?", object: "project ?token=abcdef123" }),
    md = report(r);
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
