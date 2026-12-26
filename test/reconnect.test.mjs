// The connection or the service is gone while Brave stays open. Real Brave, fake app, temporary folder.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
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
      asked.push(q);
      r.end(JSON.stringify({ nonce: "x", proof: "x" }));
    });
  other.on("error", () => setTimeout(() => other.listen(p, "127.0.0.1"), 50)); // Windows frees the port a little later
  other.listen(p, "127.0.0.1");
  await new Promise((r) => other.on("listening", r));
  assert.match((await hb()).out, /cannot control/);
  const r = await hb("ui");
  assert.equal(r.code, 1);
  assert.match(r.out, /cannot control/);
  await sleep(1700); // the sidebar asks every 1.5 seconds
  assert.ok(asked.length, "the sidebar did ask who is there");
  assert.ok(asked.every((q) => !q.headers["x-hb-key"]));
  // At most one signed question that was still on its way; after that it only asks for a proof, and believes nothing.
  const signed = asked.filter((q) => q.headers["x-hb-sign"]);
  assert.ok(signed.length <= 1 && asked.at(-1).url.startsWith("/hello"), asked.map((q) => q.url).join());
  other.closeAllConnections();
  await new Promise((done) => other.close(done));
  for (let n = 0; n < 100 && info(); n++) await sleep(100);
  assert.equal(info(), null, "the service that could not take over leaves by itself");
  assert.match((await hb()).out, /Brave is open/);
  for (const q of signed)
    assert.equal(
      (
        await fetch(`http://127.0.0.1:${p}${q.url}`, {
          method: "POST",
          headers: { origin: q.headers.origin, "x-hb-sign": q.headers["x-hb-sign"] },
          body: "{}",
        })
      ).status,
      403,
    );
});
/** The live sidebar: runs something in it. */
async function sidebar() {
  const c = await raw(),
    t = (await c.send("Target.getTargets")).targetInfos.find((t) => t.url.endsWith("/side.html"));
  assert.ok(t, "the sidebar is open");
  const { sessionId } = await c.send("Target.attachToTarget", { targetId: t.targetId, flatten: true });
  const run = async (expression) =>
    (await c.send("Runtime.evaluate", { expression, returnByValue: true }, sessionId)).result.value;
  const until = async (expression, ms = 6000) => {
    for (let end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await run(expression)) return true;
    return false;
  };
  return { run, until, close: () => c.close() };
}
test("after an update the open window gets the new sidebar; Playwright finds its way back", async () => {
  assert.match((await hb("pw", "fake/a", "snapshot")).out, /Hello alice/);
  const side = await sidebar(),
    file = path.join(HOME, "ext", "side.js"),
    now = fs.readFileSync(file, "utf8");
  await side.run("window.before=1");
  fs.writeFileSync(file, "document.title='old'");
  await killService();
  assert.match((await hb("pw", "fake/a", "snapshot")).out, /Hello alice/);
  assert.equal(fs.readFileSync(file, "utf8"), now);
  assert.ok(await side.until("!window.before&&document.body.innerText.includes('Pause the agent')"), "it was loaded again");
  side.close();
});
test("a program on the old port that never answers does not block the sidebar", async () => {
  const { port: p } = info(),
    side = await sidebar(),
    held = [],
    silent = net.createServer((s) => held.push(s.on("error", () => {})));
  await killService();
  silent.on("error", () => setTimeout(() => silent.listen(p, "127.0.0.1"), 50));
  silent.listen(p, "127.0.0.1");
  await new Promise((r) => silent.on("listening", r));
  await side.run("busy=false;act('pause');1");
  assert.ok(await side.until("!busy", 10_000), "the button works again");
  silent.close(); // it keeps the connections it had
  assert.match((await hb()).out, /Brave is open/);
  assert.ok(await side.until("state&&!busy"));
  await side.run("act('pause');1");
  assert.ok(await side.until("state?.paused&&!busy"));
  for (const s of held) s.destroy();
  side.close();
  await clickDone();
});
test("pausing while Brave is still starting: it opens, but nobody stays connected", async () => {
  const { Engine } = await import("../lib/engine.mjs"),
    blank = http.createServer((q, r) => r.end("<title>x</title>")).listen(0, "127.0.0.1");
  await new Promise((r) => blank.on("listening", r));
  const service = { port: blank.address().port, key: "k" },
    saved = path.join(HOME, "sessions.json");
  try {
    for (const ms of [0, 60, 700]) {
      await hb("stop");
      // Saved session cookies make starting take longer; only what was not opened yet may stay on disk.
      const sid = { name: "x", value: "1", domain: "fake.test", path: "/", session: true };
      fs.writeFileSync(saved, JSON.stringify({ ...JSON.parse(fs.readFileSync(saved, "utf8")), "fake/gone": [sid] }));
      const e = new Engine({ origin: `http://127.0.0.1:${service.port}`, config: service, service }, () => {}),
        starting = e.start();
      await sleep(ms);
      await e.pause();
      await starting;
      assert.deepEqual([e.running, e.paused, e.cdp.closed], [true, true, true], `after ${ms} ms`);
      await assert.rejects(e.open("fake/a"), /paused/);
      assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(saved, "utf8"))), ["fake/gone"]);
      await e.resume();
      assert.ok(e.of("fake/a").length);
      await e.quit();
    }
    // Paused while Brave was closed: opening it changes nothing about that.
    const e = new Engine({ origin: `http://127.0.0.1:${service.port}`, config: service, service }, () => {});
    await e.pause();
    const starting = e.start();
    await sleep(300);
    await e.pause();
    assert.equal(e.cdp.closed, true, "pausing again waits until nothing is connected");
    await starting;
    assert.deepEqual([e.running, e.paused, e.cdp.closed], [true, true, true]);
    await e.resume();
    assert.deepEqual([e.paused, e.cdp.closed], [false, false]);
    await e.quit();
  } finally {
    blank.closeAllConnections();
    blank.close();
  }
  assert.equal((await hb("ui")).code, 0);
  await sleep(600);
});
test("connection lost, as when the computer sleeps: it comes back; a closed Brave is really closed", async () => {
  await hb("stop");
  const { Engine } = await import("../lib/engine.mjs"),
    blank = http.createServer((q, r) => r.end("<title>x</title>")).listen(0, "127.0.0.1");
  await new Promise((r) => blank.on("listening", r));
  const service = { port: blank.address().port, key: "k" };
  let gone = 0,
    drops = 0,
    early;
  const e = new Engine(
    { origin: `http://127.0.0.1:${service.port}`, config: service, service },
    () => gone++,
    () => {
      drops++;
      early = e.back(0); // someone who cannot wait
    },
  );
  try {
    await e.start();
    await e.open("fake/b", url);
    const brave = B.pid(),
      before = e.epoch;
    for (let i = 1; i <= 3; i++) {
      e.cdp.close();
      for (let n = 0; n < 100 && drops < i; n++) await sleep(20);
      assert.equal(await early, false, "not back yet, and it says so");
      assert.equal(await e.back(), true);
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
    assert.equal(e.cdp.closed, true);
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
