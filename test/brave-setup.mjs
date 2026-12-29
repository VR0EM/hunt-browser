// Shared by the tests with a real Brave: a fake app, a temporary folder and some helpers.
import test from "node:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CI_ARGS, start } from "./fixture.mjs";
export const HOME = (process.env.HUNT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "hb-brave-")));
process.env.HUNT_BRAVE_ARGS = JSON.stringify(["--host-resolver-rules=MAP fake.test 127.0.0.1", ...CI_ARGS]);
export const S = await import("../lib/store.mjs"),
  B = await import("../lib/brave.mjs"),
  R = await import("../lib/index.mjs"),
  { Cdp, sleep } = await import("../lib/cdp.mjs"),
  { findBraveProcess } = await import("../lib/platform.mjs"),
  { accountKey, ask, info, endpoint } = await import("../lib/client.mjs");
export const app = await start(),
  port = new URL(app.url).port,
  url = `http://fake.test:${port}`;
export const acct = (l) => S.account(`fake/${l}`);
export const hb = (...a) => hbLive(() => {}, ...a);
/** The same, and `onText` hears what it says while it is running. */
export const hbLive = (onText, ...a) =>
  new Promise((r) => {
    const p = spawn(process.execPath, [path.join(import.meta.dirname, "../hb.mjs"), ...a], { env: process.env });
    let out = "";
    p.stdout.on("data", (d) => onText((out += d)));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => r({ code, out }));
  });
export async function evalIn(l, expression) {
  const c = await R.connect(acct(l));
  try {
    const t = (await c.send("Target.getTargets")).targetInfos.find(
      (x) => x.url.includes("fake.test") && !x.url.includes("/.hb-"), // not the tab a running command sends its requests from
    );
    const { sessionId } = await c.send("Target.attachToTarget", { targetId: t.targetId, flatten: true });
    return (await c.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId)).result.value;
  } finally {
    c.close();
  }
}
export const raw = async () => {
  const p = /--remote-debugging-port=(\d+)/.exec(findBraveProcess(B.PROFILE)?.command || "")[1];
  return Cdp.connect((await (await fetch(`http://127.0.0.1:${p}/json/version`)).json()).webSocketDebuggerUrl);
};
/** Asks something the way the sidebar does. */
export async function panel(name, body = {}, { key = accountKey(info().key, "sidebar"), signed = name } = {}) {
  const at = `http://127.0.0.1:${info().port}`,
    headers = { origin: `chrome-extension://${B.EXT_ID}` },
    { nonce } = await (await fetch(`${at}/hello?c=12345678`, { method: "POST", headers })).json(),
    text = JSON.stringify(body);
  headers["x-hb-sign"] = accountKey(key, `${nonce} ${signed} ${text}`);
  return fetch(`${at}/api/${name}`, { method: "POST", headers, body: text });
}
/** What the button in the sidebar does. */
export const clickDone = () => panel("resume");
export const state = () => ask("state"),
  H1 = "document.querySelector('h1').textContent";
test.after(async () => {
  await R.done();
  await hb("stop");
  app.stop();
  for (let i = 0; i < 50 && B.pid(); i++) await sleep(100);
  fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 5 });
  setTimeout(() => process.exit(), 500).unref();
});
