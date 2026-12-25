// The connection or the service is gone while Brave stays open. Real Brave, fake app, temporary folder.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { acct, ask, B, clickDone, endpoint, evalIn, H1, hb, HOME, info, R, raw, S, sleep, state, url } from "./brave-setup.mjs";

test.before(async () => {
  S.create("fake", ["a", "b"], { url, domains: ["fake.test"] });
  assert.equal((await hb("ui")).code, 0);
  for (const [l, u] of [
    ["a", "alice"],
    ["b", "bob"],
  ])
    await ask("open", { ref: `fake/${l}`, url: `${url}/login?user=${u}` });
  await sleep(500);
});

/** Stops the service the hard way; Brave stays open. */
async function killService(signal = "SIGKILL") {
  const { pid } = info();
  process.kill(pid, signal);
  for (let i = 0; i < 100 && B.isAlive(pid); i++) await sleep(20);
}
test("service gone while Brave is open: the next command takes over the window", async () => {
  const was = info(),
    brave = B.pid(),
    address = await endpoint("fake/a");
  for (const signal of ["SIGKILL", "SIGTERM"]) {
    await killService(signal);
    assert.match((await hb()).out, /Brave is open/);
    assert.deepEqual([info().port, info().key], [was.port, was.key], "the sidebar still has the right address");
    assert.equal(B.pid(), brave, "the same window");
    assert.equal(await evalIn("a", H1), "Hello alice");
    assert.equal(await evalIn("b", H1), "Hello bob");
    assert.equal(fs.existsSync(path.join(HOME, "sessions.json")), false);
  }
  assert.equal(await endpoint("fake/a"), address);
  await killService();
  assert.match((await hb("stop")).out, /logins are kept/);
  assert.equal(B.pid(), 0);
  assert.equal(fs.existsSync(path.join(HOME, "window.json")), false);
  assert.match((await hb("stop")).out, /already closed/);
  assert.equal((await hb("ui")).code, 0);
  await sleep(900);
  assert.equal(await evalIn("b", H1), "Hello bob");
});
test("service gone during a pause or a login: only a human can continue", async () => {
  for (const [how, body, says] of [
    ["pause", {}, /agent is paused/],
    ["login", { ref: "fake/b" }, /logging in to fake\/b/],
  ]) {
    await ask(how, body);
    await killService();
    assert.match((await hb()).out, says);
    await assert.rejects(ask("open", { ref: "fake/a" }), /paused/);
    await assert.rejects(R.connect(acct("a")));
    assert.notEqual((await hb("stop")).code, 0);
    assert.equal((await clickDone()).status, 200);
    assert.equal((await state()).paused, false);
    assert.equal(await evalIn("a", H1), "Hello alice");
  }
});
test("service gone and its port taken: hb says so instead of 'closed'", async () => {
  const { port: p } = info();
  await killService();
  const asked = [],
    other = http.createServer((q, r) => {
      if (q.headers["x-hb-key"] && !q.headers.origin) asked.push(q.url);
      r.end("{}");
    });
  other.on("error", () => setTimeout(() => other.listen(p, "127.0.0.1"), 50)); // Windows frees the port a little later
  other.listen(p, "127.0.0.1");
  await new Promise((r) => other.on("listening", r));
  assert.match((await hb()).out, /cannot control/);
  const r = await hb("ui");
  assert.equal(r.code, 1);
  assert.match(r.out, /cannot control/);
  assert.deepEqual(asked, [], "another program never gets our key");
  other.closeAllConnections();
  await new Promise((done) => other.close(done));
  await killService();
  assert.match((await hb()).out, /Brave is open/);
});
test("connection lost, as when the computer sleeps: it comes back; a closed Brave is really closed", async () => {
  await hb("stop");
  const { Engine } = await import("../lib/engine.mjs"),
    blank = http.createServer((q, r) => r.end("<title>x</title>")).listen(0, "127.0.0.1");
  await new Promise((r) => blank.on("listening", r));
  const service = { port: blank.address().port, key: "k" };
  let gone = 0,
    drops = 0;
  const e = new Engine(
    { origin: `http://127.0.0.1:${service.port}`, config: service, service },
    () => gone++,
    () => drops++,
  );
  try {
    await e.start();
    await e.open("fake/b", url);
    const brave = B.pid(),
      before = e.epoch;
    for (let i = 1; i <= 3; i++) {
      e.cdp.close();
      for (let n = 0; n < 100 && drops < i; n++) await sleep(20);
      await e.back();
      assert.ok(e.of("fake/b").length);
      assert.equal(drops, i);
    }
    assert.ok(e.epoch > before);
    assert.equal(e.cdp.closed, false);
    await e.open("fake/b", `${url}/?again`);

    // Pausing while the connection is coming back: nothing may stay connected.
    e.cdp.close();
    for (let n = 0; n < 100 && drops < 4; n++) await sleep(5);
    await e.pause();
    await sleep(300);
    assert.equal(e.cdp, null);
    await e.resume();
    assert.ok(e.of("fake/b").length);
    assert.equal(gone, 0);

    // The human quits Brave.
    const c = await raw();
    await c.send("Browser.close").catch(() => {});
    for (let n = 0; n < 200 && !gone; n++) await sleep(50);
    assert.deepEqual([gone, e.running, B.isAlive(brave)], [1, false, false]);
  } finally {
    if (B.pid()) await (await raw()).send("Browser.close").catch(() => {});
    blank.closeAllConnections();
    blank.close();
  }
  for (let i = 0; i < 50 && B.pid(); i++) await sleep(100);
  assert.equal((await hb("ui")).code, 0);
  await sleep(900);
  assert.equal(await evalIn("b", H1), "Hello bob");
});
