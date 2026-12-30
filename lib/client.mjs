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
/** Is this process still there? */
export const exists = (pid) => {
  if (!(pid > 0)) return false; // 0 means "my own group" and always exists
  try {
    return process.kill(pid, 0);
  } catch (e) {
    return e.code === "EPERM";
  }
};
/** Does the service answer? One that is only busy gets some more time, so we never start a second one next to it. */
const alive = async (i) => {
  // First the process: when it is gone, another program may have its port, and that must not get our key.
  for (let n = 0; i && n < 4 && exists(i.pid); n++) {
    const r = await call(i, "ping", {}, 1500).catch(() => null);
    if (r) return r.ok;
    await sleep(100);
  }
  return false;
};
const WINDOW = path.join(S.HOME, "window.json");
/** What the service noted about the Brave window that is open now, or null. It outlives the service, so a new one can take over. */
export function openWindow() {
  try {
    const w = JSON.parse(fs.readFileSync(WINDOW, "utf8"));
    return w.brave.ws && w.service.key && exists(w.brave.pid) ? w : null;
  } catch {
    return null;
  }
}
export const noteWindow = (w) => (w ? S.writeSafely(WINDOW, JSON.stringify(w)) : fs.rmSync(WINDOW, { force: true }));
const LOCK = path.join(S.HOME, "service.lock");
/** Only one command at a time may start the service. Returns false if another one is doing that. */
export function lock(file = LOCK, again = true) {
  try {
    fs.closeSync(fs.openSync(file, "wx", 0o600));
    return true;
  } catch (e) {
    if (e.code !== "EEXIST" && e.code !== "EPERM") throw e;
    return again && old(file) && clear(file) && lock(file, false);
  }
}
/** A lock this old was left behind by a command that was killed. */
const old = (file) => {
  const since = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
  return since && Date.now() - since > 20_000;
};
/** Removes an old lock, one command at a time: otherwise a second one could remove the new lock of the first. */
function clear(file) {
  const busy = `${file}.clearing`;
  try {
    fs.mkdirSync(busy);
  } catch {
    if (old(busy)) fs.rmSync(busy, { recursive: true, force: true }); // for the next command
    return false;
  }
  try {
    if (!old(file)) return false;
    fs.rmSync(file, { force: true });
    return true;
  } finally {
    fs.rmSync(busy, { recursive: true, force: true });
  }
}
function spawnService() {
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
}
async function startService() {
  fs.mkdirSync(S.HOME, { recursive: true, mode: 0o700 });
  let ours = false;
  try {
    for (let n = 0; n < 80; n++) {
      const i = info();
      if (await alive(i)) return i;
      // Keep trying to get the lock: whoever had it may have been killed. Someone else may also have finished just before we got it.
      if (!ours && (ours = lock()) && !(await alive(info()))) spawnService();
      await sleep(100);
    }
  } finally {
    if (ours) fs.rmSync(LOCK, { force: true });
  }
  S.fail(`The service did not start. See ${path.join(S.HOME, "service.log")}`);
}

/** Asks the service something and starts it if needed. With start = false: null if there is no window either. */
export async function ask(name, body, { start = true } = {}) {
  let r;
  for (const until = Date.now() + 15_000; ; await sleep(200)) {
    let i = info();
    if (!(await alive(i))) {
      if (!start && !openWindow()) return null;
      i = await startService();
    }
    try {
      r = await call(i, name, body);
    } catch (e) {
      // Refused means it never arrived, so asking again is safe.
      if (e.cause?.code !== "ECONNREFUSED" || Date.now() > until)
        S.fail(`The service did not answer (${e.cause?.code || e.name})`);
      continue;
    }
    if (r.status !== 503 || Date.now() > until) break; // 503: closing, restarting or connecting
  }
  const d = await r.json();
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
