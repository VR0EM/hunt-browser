// Real Brave, fake app, temporary folder. Opens a window for a moment.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { CI_ARGS, start } from "./fixture.mjs";
const HOME = (process.env.HUNT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "hb-brave-")));
process.env.HUNT_BRAVE_ARGS = JSON.stringify(["--host-resolver-rules=MAP fake.test 127.0.0.1", ...CI_ARGS]);
const S = await import("../lib/store.mjs"),
  B = await import("../lib/brave.mjs"),
  R = await import("../lib/index.mjs"),
  { Cdp, sleep } = await import("../lib/cdp.mjs"),
  { findBraveProcess } = await import("../lib/platform.mjs"),
  { ask, info, endpoint } = await import("../lib/client.mjs");
const app = await start(),
  port = new URL(app.url).port,
  url = `http://fake.test:${port}`;
const acct = (l) => S.account(`fake/${l}`);
const hb = (...a) =>
  new Promise((r) => {
    const p = spawn(process.execPath, [path.join(import.meta.dirname, "../hb.mjs"), ...a], { env: process.env });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => r({ code, out }));
  });
async function evalIn(l, expression) {
  const c = await R.connect(acct(l));
  try {
    const t = (await c.send("Target.getTargets")).targetInfos.find((x) => x.url.includes("fake.test"));
    const { sessionId } = await c.send("Target.attachToTarget", { targetId: t.targetId, flatten: true });
    return (await c.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId)).result.value;
  } finally {
    c.close();
  }
}
const raw = async () => {
  const p = /--remote-debugging-port=(\d+)/.exec(findBraveProcess(B.PROFILE)?.command || "")[1];
  return Cdp.connect((await (await fetch(`http://127.0.0.1:${p}/json/version`)).json()).webSocketDebuggerUrl);
};
/** What the button in the sidebar does. */
const clickDone = () =>
  fetch(`http://127.0.0.1:${info().port}/api/resume`, {
    method: "POST",
    headers: { "x-hb-key": info().key, origin: `chrome-extension://${B.EXT_ID}` },
  });
const state = () => ask("state"),
  H1 = "document.querySelector('h1').textContent";
test.after(async () => {
  await R.done();
  await hb("stop");
  app.stop();
  for (let i = 0; i < 50 && B.pid(); i++) await sleep(100);
  fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 5 });
  setTimeout(() => process.exit(), 500).unref();
});

test("open: every account its own login, in one window, with a sidebar", async () => {
  S.create("fake", ["a", "b"], { url, domains: ["fake.test"] });
  assert.match((await hb("ui")).out, /with the sidebar/);
  for (const [l, u] of [
    ["a", "alice"],
    ["b", "bob"],
  ])
    await ask("open", { ref: `fake/${l}`, url: `${url}/login?user=${u}` });
  await sleep(500);
  assert.equal(await evalIn("a", H1), "Hello alice");
  assert.equal(await evalIn("b", H1), "Hello bob");
  assert.notEqual(await evalIn("a", "navigator.webdriver"), true);
  const c = await raw();
  try {
    const w = new Set();
    for (const t of (await c.send("Target.getTargets")).targetInfos.filter((t) => t.url.includes("fake.test")))
      w.add((await c.send("Browser.getWindowForTarget", { targetId: t.targetId })).windowId);
    assert.equal(w.size, 1);
  } finally {
    c.close();
  }
});
test("a second tab stays in the same account", async () => {
  await ask("open", { ref: "fake/a", url: `${url}/?two` });
  const s = await state();
  assert.equal(s.programs[0].accounts[0].tabs, 2);
  assert.equal(s.programs[0].accounts[1].tabs, 1);
  await sleep(300);
  assert.equal(await evalIn("a", H1), "Hello alice");
});
test("gate: a tool only sees its own account", async () => {
  const c = await R.connect(acct("a")),
    r = await raw();
  try {
    const all = (await r.send("Target.getTargets")).targetInfos,
      mine = (await c.send("Target.getTargets")).targetInfos,
      st = await state();
    assert.equal(mine.length, 2);
    assert.ok(mine.every((t) => st.tabs[t.targetId] === "fake/a"));
    const b = Object.entries(st.tabs).find(([, x]) => x === "fake/b")[0],
      ext = all.find((t) => t.url.startsWith("chrome-extension:"));
    assert.ok(ext);
    for (const targetId of [b, ext.targetId])
      for (const m of ["Target.attachToTarget", "Target.closeTarget", "Target.getTargetInfo", "Target.activateTarget"])
        await assert.rejects(c.send(m, { targetId, flatten: true }), /does not belong to this account/, m);
    for (const m of [
      "Browser.close",
      "Storage.getCookies",
      "Target.attachToBrowserTarget",
      "Target.exposeDevToolsProtocol",
      "SystemInfo.getProcessInfo",
    ])
      await assert.rejects(c.send(m, {}), /not allowed|does not work per account/, m);
    await assert.rejects(c.send("Runtime.evaluate", { expression: "1" }, "made-up"), /does not belong/);
    const seen = [];
    c.on((e) => {
      if (e.method === "Target.attachedToTarget" || e.method === "Target.targetCreated") seen.push(e.params.targetInfo.url);
    });
    await c.send("Target.setDiscoverTargets", { discover: true });
    await c.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    await sleep(700);
    assert.ok(seen.length >= 2);
    assert.ok(
      seen.every((u) => u.includes("fake.test")),
      seen.join(),
    );
  } finally {
    c.close();
    r.close();
  }
});
test("a tab outside every account belongs to nobody", async () => {
  const r = await raw();
  try {
    const { targetId } = await r.send("Target.createTarget", { url });
    await sleep(800);
    assert.equal((await state()).tabs[targetId], null);
    const c = await R.connect(acct("a"));
    try {
      await assert.rejects(c.send("Target.attachToTarget", { targetId, flatten: true }), /does not belong/);
    } finally {
      c.close();
    }
    await r.send("Target.closeTarget", { targetId });
  } finally {
    r.close();
  }
});
test("comparing finds the leak, and the closed route stays closed", async () => {
  const codes = async (p, o) =>
    (await R.compare([acct("a"), acct("b")], p, { anon: true, ...o })).map((r) => r.verdict?.code || r.status);
  assert.deepEqual(await codes("/api/invoices/1"), [200, "same", "refused"]);
  assert.deepEqual(await codes("/api/notes/1"), [200, "refused", "refused"]);
  assert.deepEqual(await codes("/api/bearer/1"), [401, "no-baseline", "no-baseline"]);
  assert.deepEqual(await codes("/api/bearer/1", { auth: true }), [200, "refused", "refused"]);
  assert.ok(app.seen.filter((x) => x.includes(".hb-")).length <= 6, "only in a lab, and then one helper page per worker tab");
});
test("a normal server never sees the helper page", async () => {
  // Brave treats 127.0.0.1 as a normal secure origin; there we fill in the helper page ourselves, as for a site on the internet.
  S.create("solo", ["a"], { url: app.url, domains: ["127.0.0.1"] });
  await ask("open", { ref: "solo/a", url: `${app.url}/login?user=carol` });
  const n = app.seen.length;
  const r = await R.send(S.account("solo/a"), "/api/notes/3");
  assert.equal(r.status, 200, r.error);
  assert.deepEqual(
    app.seen
      .slice(n)
      .filter((x) => !/bearer|invoices|favicon/.test(x))
      .filter((x) => x.includes(".hb-")),
    [],
  );
  await R.done();
  await ask("remove", { ref: "solo/a" });
});
test("outside the scope and writing: nothing leaves", async () => {
  const n = app.seen.length,
    a = acct("a");
  await assert.rejects(R.send(a, "https://example.com/"), /outside the scope/);
  await assert.rejects(R.send(a, "//example.com/x"), /outside the scope/);
  await assert.rejects(R.send(a, "/api/notes/1", { method: "DELETE" }), /--write/);
  await assert.rejects(ask("open", { ref: "fake/a", url: "https://example.com" }), /outside the scope/);
  assert.equal(app.seen.length, n);
  assert.match((await R.send(a, "/away")).error, /blocked/);
  assert.equal(app.outside.length, 0, "a redirect outside the scope must be blocked");
});
test("secrets do not reach output or log", async () => {
  const { out } = await hb("as", "fake/a", "GET", "/api/secret?token=abc123xyz");
  assert.match(out, /alice/);
  const log = fs.readFileSync(path.join(HOME, "log.jsonl"), "utf8");
  assert.match(log, /secret/);
  for (const t of [out, log]) for (const s of ["supersecret", "abc123xyz", "tok-"]) assert.ok(!t.includes(s), s);
});
test("sweep and net find the app's requests", async () => {
  const n = (await hb("net", "fake/a", "2", "--reload")).out;
  assert.match(n, /invoices\/1/, n);
  assert.match(n, /authorization/i);
  assert.ok(!n.includes("tok-"));
  const s = (await hb("run", "fake", "sweep", "a", "b", "--auth")).out;
  assert.match(s, /! \/api\/invoices\/1/, s);
  assert.match(s, /\n1 to look at/);
});
test("Playwright only drives the right account", async () => {
  const s = await hb("pw", "fake/b", "snapshot");
  assert.match(s.out, /Hello bob/, s.out);
  const l = await hb("pw", "fake/b", "tab-list");
  assert.ok(!/alice|extension/.test(l.out), l.out);
  const r = await hb("pw", "fake/b", "click", "getByRole('button', { name: 'Open project' })");
  assert.equal(r.code, 0, r.out);
  assert.equal(await evalIn("b", "document.title"), "clicked");
  assert.match((await hb("pw", "fake/b", "cookie-list")).out, /prints cookies/);
});
test("worker tabs are not left behind", async () => {
  await R.done();
  await sleep(300);
  const s = await state();
  assert.deepEqual(
    s.programs[0].accounts.map((a) => a.tabs),
    [2, 1],
  );
});
test("login and pause: all connections close, the agent cannot continue by itself", async () => {
  const c = await R.connect(acct("a"));
  let closed = false;
  c.onclose(() => (closed = true));
  await hb("login", "fake/a");
  await sleep(200);
  assert.ok(closed);
  const s = await state();
  assert.equal(s.login, "fake/a");
  assert.ok(s.paused);
  for (const a of [
    ["as", "fake/b", "GET", "/api/notes/2"],
    ["pw", "fake/b", "snapshot"],
    ["open", "fake/b"],
    ["net", "fake/a", "1"],
    ["close", "fake/a"],
    ["restart"],
  ]) {
    const r = await hb(...a);
    assert.notEqual(r.code, 0, a[0]);
    assert.match(r.out, /paused/, a[0]);
  }
  assert.match((await hb("resume")).out, /Unknown/);
  await assert.rejects(ask("resume"), /Only a human/);
  assert.equal((await state()).paused, true);
  await clickDone();
  const n = await state();
  assert.equal(n.paused, false);
  assert.equal(n.programs[0].accounts[0].ready, true);
  assert.equal((await R.send(acct("a"), "/api/notes/1")).status, 200);
  assert.match((await hb("pw", "fake/b", "snapshot")).out, /Hello bob/);
  await R.done();
});
test("service: strangers do not get in", async () => {
  const { port: p, key } = info(),
    post = (h, name = "state", host) =>
      new Promise((r) => {
        const q = http.request(
          {
            host: "127.0.0.1",
            port: p,
            method: "POST",
            path: `/api/${name}`,
            headers: { "content-type": "application/json", ...(host ? { host } : {}), ...h },
          },
          (x) => {
            x.resume();
            r(x.statusCode);
          },
        );
        q.end("{}");
      });
  const ext = `chrome-extension://${B.EXT_ID}`;
  assert.equal(await post({ "x-hb-key": key }), 200);
  assert.equal(await post({ "x-hb-key": key, origin: ext }), 200);
  assert.equal(await post({}), 403);
  assert.equal(await post({ "x-hb-key": "0".repeat(48) }), 403);
  assert.equal(await post({ "x-hb-key": key }, "state", "evil.test"), 403);
  for (const origin of [
    "https://evil.test",
    "null",
    `http://127.0.0.1:${p}`,
    "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
  ])
    assert.equal(await post({ "x-hb-key": key, origin }), 403, origin);
  for (const n of ["remove", "quit", "open", "restart"]) assert.equal(await post({ "x-hb-key": key, origin: ext }, n), 403, n);
  const ws = (u, o = {}) =>
      new Promise((r) => {
        const w = new WebSocket(u, o);
        w.on("open", () => {
          w.close();
          r(true);
        }).on("error", () => r(false));
      }),
    good = await endpoint("fake/a");
  assert.equal(await ws(good), true);
  assert.equal(await ws(good, { headers: { origin: "https://evil.test" } }), false);
  assert.equal(await ws(good.replace(/key=.*/, "key=x")), false);
  assert.equal(await ws(good.replace("fake/a", "fake/zz")), false);
  // The address of one account opens no other account and not the service itself.
  assert.equal(await ws(good.replace("fake/a", "fake/b")), false);
  assert.equal(await post({ "x-hb-key": new URL(good).searchParams.get("key") }), 403);
});
test("restart: tabs and logins stay, session cookies too", async () => {
  assert.equal((await hb("restart")).code, 0);
  await sleep(1200);
  assert.equal(await evalIn("a", H1), "Hello alice");
  assert.equal(await evalIn("b", H1), "Hello bob");
  assert.equal(fs.existsSync(path.join(HOME, "sessions.json")), false);
  await hb("stop");
  assert.equal(B.pid(), 0);
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(HOME, "sessions.json")).mode & 0o777, 0o600);
  const u = await hb("ui");
  assert.equal(u.code, 0, u.out);
  await sleep(1000);
  assert.equal((await R.send(acct("b"), "/api/notes/2")).status, 200);
  await R.done();
});
test("starting right after stopping: Brave stays under control", async () => {
  await ask("quit");
  await ask("start");
  await sleep(900);
  assert.equal((await ask("state", {}, { start: false }))?.running, true);
  assert.ok(B.pid());
  assert.equal(await evalIn("b", H1), "Hello bob");
  await ask("quit");
  const r = await hb("ui");
  assert.equal(r.code, 0, r.out);
  await sleep(900);
  assert.equal((await R.send(acct("b"), "/api/notes/2")).status, 200);
  await R.done();
});
test("proxy: scope only, with a restart, and closed when it goes away", async () => {
  const via = [],
    px = http.createServer((q, r) => {
      via.push(q.url);
      const u = new URL(q.url);
      q.pipe(
        http.request(
          { host: "127.0.0.1", port: u.port, path: u.pathname + u.search, method: q.method, headers: q.headers },
          (a) => {
            r.writeHead(a.statusCode, a.headers);
            a.pipe(r);
          },
        ),
      );
    });
  await new Promise((r) => px.listen(0, "127.0.0.1", r));
  const r = await hb("proxy", `127.0.0.1:${px.address().port}`);
  assert.equal(r.code, 0, r.out);
  await sleep(600);
  const n = via.length;
  assert.equal((await R.send(acct("a"), "/api/notes/1")).status, 200);
  assert.ok(via.length > n);
  assert.ok(
    via.every((u) => u.includes("fake.test")),
    via.join(),
  );
  assert.equal((await R.send(acct("a"), "/api/invoices/1", { anon: true })).status, 401);
  assert.ok(via.length > n + 1);
  px.closeAllConnections();
  px.close();
  const seen = app.seen.length;
  assert.ok((await R.send(acct("a"), "/api/notes/1")).error);
  assert.equal(app.seen.length, seen, "without the proxy nothing may go direct");
  await R.done();
  assert.equal((await hb("proxy", "off")).code, 0);
});
test("remove: gone from Brave, and a new account with the same name starts empty", async () => {
  assert.match((await hb("rm", "fake/a")).out, /--yes/);
  const r = await hb("rm", "fake/a", "--yes");
  assert.equal(r.code, 0, r.out);
  assert.throws(() => acct("a"), /does not exist/);
  await ask("create", { program: "fake" });
  await ask("open", { ref: "fake/a" });
  await sleep(500);
  assert.equal(await evalIn("a", H1), "Hello nobody");
  assert.equal(await evalIn("b", H1), "Hello bob");
});
