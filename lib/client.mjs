// How hb and scripts talk to the service. Starts the service when it is not running yet.
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sleep } from "./cdp.mjs";
import * as S from "./store.mjs";

export const INFO = path.join(S.HOME, "service.json");
export const info = () => {
  try {
    return JSON.parse(fs.readFileSync(INFO, "utf8"));
  } catch {
    return null;
  }
};
const call = (i, name, body = {}, ms = 60000) =>
  fetch(`http://127.0.0.1:${i.port}/api/${name}`, {
    method: "POST",
    headers: { "x-hb-key": i.key, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(ms),
  });
const alive = async (i) =>
  !!i &&
  (await call(i, "ping", {}, 1500).then(
    (r) => r.ok,
    () => false,
  ));

/** Asks the service something and starts it if needed. With start = false: null if it does not run. */
export async function ask(name, body, { start = true } = {}) {
  let i = info();
  if (!(await alive(i))) {
    if (!start) return null;
    fs.mkdirSync(S.HOME, { recursive: true, mode: 0o700 });
    fs.rmSync(INFO, { force: true });
    const out = fs.openSync(path.join(S.HOME, "service.log"), "w", 0o600);
    try {
      spawn(process.execPath, [path.join(import.meta.dirname, "service.mjs"), "--serve"], {
        detached: true,
        stdio: ["ignore", out, out],
        env: process.env,
        windowsHide: true,
      }).unref();
    } finally {
      fs.closeSync(out);
    }
    for (let n = 0; n < 60 && !(await alive((i = info()))); n++) await sleep(100);
    if (!(await alive(i))) S.fail(`The service did not start. See ${path.join(S.HOME, "service.log")}`);
  }
  const r = await call(i, name, body),
    d = await r.json();
  if (!r.ok) S.fail(d.error || "Something went wrong in the service");
  return d;
}
/** Every account has its own key, so an address for one account opens nothing else. */
export const accountKey = (key, ref) => createHmac("sha256", key).update(ref).digest("hex");
/** Address through which a CDP tool only sees this account. */
export async function endpoint(ref) {
  await ask("ready", { ref });
  const i = info();
  return `ws://127.0.0.1:${i.port}/cdp/${ref}?key=${accountKey(i.key, ref)}`;
}
