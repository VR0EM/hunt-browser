// Starts and stops the one Brave window and talks to it over CDP. Only the service (service.mjs) uses this.
// Brave does not set navigator.webdriver with a fixed debugging port; we do not change or hide anything ourselves.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { debloatBrowser, debloatProfile } from "./debloat.mjs";
import { braveBinary, findBravePid, launchBrave, setMode } from "./platform.mjs";
import { HOME, fail, load, program, programNames, proxyFor, setting } from "./store.mjs";

export const PROFILE = path.join(HOME, "brave");
const EXT_SRC = path.join(import.meta.dirname, "..", "ext"),
  EXT = path.join(HOME, "ext");
export const EXT_ID = "pmgajpjimnpkombcemegkpjgfmkaifin"; // follows from "key" in ext/manifest.json
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Process id of our Brave window, or 0. */
export const pid = () => findBravePid(PROFILE);
/** Cheap check on a process we already found (looking it up again is slow on Windows). */
export function isAlive(id) {
  if (!id) return false;
  try {
    return process.kill(id, 0);
  } catch (e) {
    return e.code === "EPERM";
  }
}
/** Which domains go through which proxy. Everything else (password manager, extensions) goes direct. */
export function pac(reg = load()) {
  const rules = [];
  for (const n of programNames(reg)) {
    const p = program(n, reg),
      via = proxyFor(p, reg);
    if (via) rules.push([p.domains, via.address]);
  }
  // No DIRECT fallback: if the proxy goes away, nothing reaches the target.
  return `function FindProxyForURL(u,h){h=h.toLowerCase();var r=${JSON.stringify(rules)};for(var i=0;i<r.length;i++)for(var j=0;j<r[i][0].length;j++){var d=r[i][0][j];if(h===d||h.slice(-d.length-1)==="."+d)return"PROXY "+r[i][1]}return"DIRECT"}`;
}
export const reachable = (host, port) =>
  new Promise((r) => {
    const s = net.connect({ host, port, timeout: 2500 });
    const end = (v) => {
      s.destroy();
      r(v);
    };
    s.on("connect", () => end(true))
      .on("error", () => end(false))
      .on("timeout", () => end(false));
  });
const freePort = () =>
  new Promise((r) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => r(port));
    });
  });

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return e.code === "ENOENT" ? {} : fail(`Cannot read ${file}: ${e.message}`);
  }
};
function prepare(config) {
  fs.mkdirSync(path.join(PROFILE, "Default"), { recursive: true, mode: 0o700 });
  fs.closeSync(fs.openSync(path.join(PROFILE, "First Run"), "a"));
  const file = path.join(PROFILE, "Default", "Preferences"),
    stateFile = path.join(PROFILE, "Local State");
  const p = readJson(file),
    debloat = setting("debloat");
  if (debloat !== undefined) {
    debloatProfile(p, debloat);
    fs.writeFileSync(stateFile, JSON.stringify(debloatBrowser(readJson(stateFile), debloat)), { mode: 0o600 });
  }
  ((p.brave ??= {}).containers ??= {}).enabled = true;
  p.brave.containers.list ??= [];
  (p.session ??= {}).restore_on_startup ??= 1; // continue where you left off
  const pins = ((p.extensions ??= {}).pinned_extensions ??= []);
  if (!pins.includes(EXT_ID)) pins.push(EXT_ID);
  fs.writeFileSync(file, JSON.stringify(p), { mode: 0o600 });
  fs.rmSync(EXT, { recursive: true, force: true });
  fs.cpSync(EXT_SRC, EXT, { recursive: true });
  setMode(EXT, 0o700);
  fs.writeFileSync(path.join(EXT, "config.js"), `const HB = ${JSON.stringify(config)};\n`, { mode: 0o600 });
}
function missingBrave() {
  if (process.env.HUNT_BRAVE) return `Brave was not found at HUNT_BRAVE (${process.env.HUNT_BRAVE}).`;
  return "Brave was not found. Install it from https://brave.com (1.95 or newer), or set HUNT_BRAVE to its binary. Snap and Flatpak builds are not supported because their sandbox cannot reach the profile folder.";
}
export async function launch(config) {
  const bin = braveBinary();
  if (!bin) fail(missingBrave());
  for (let i = 0; i < 20 && pid(); i++) await sleep(150); // just closed: wait until it is really gone
  if (pid()) fail("A hunt-browser window is already open that this service does not control. Quit it and try again.");
  prepare(config);
  const port = await freePort(),
    script = pac(),
    reg = load();
  const pins = [
    ...new Set(
      programNames(reg)
        .map((n) => proxyFor(program(n, reg), reg)?.pin)
        .filter(Boolean),
    ),
  ].join(",");
  const args = [
    `--user-data-dir=${PROFILE}`,
    `--remote-debugging-port=${port}`,
    "--no-first-run",
    "--no-default-browser-check",
    `--load-extension=${EXT}`,
    `--proxy-pac-url=data:application/x-ns-proxy-autoconfig;base64,${Buffer.from(script).toString("base64")}`,
    ...(pins ? [`--ignore-certificate-errors-spki-list=${pins}`] : []),
    ...(process.env.HUNT_BRAVE_ARGS ? JSON.parse(process.env.HUNT_BRAVE_ARGS) : []),
  ];
  try {
    await launchBrave(bin, args);
  } catch (e) {
    fail(e.message);
  }
  for (let i = 0; i < 160; i++) {
    const v = await fetch(`http://127.0.0.1:${port}/json/version`).then(
      (r) => r.json(),
      () => null,
    );
    if (v) return { port, ws: v.webSocketDebuggerUrl, version: v.Browser, pac: script };
    await sleep(125);
  }
  fail(
    "Brave did not come up within 20 seconds. Just installed? Open Brave once yourself and answer its questions, then try again.",
  );
}
/** Opens a tab in a container. Brave only offers this on its command line. */
export function openInContainer(name, url) {
  const bin = braveBinary();
  if (!bin) fail(missingBrave());
  const child = spawn(bin, [`--user-data-dir=${PROFILE}`, `--container=${name}`, url], { stdio: "ignore", detached: true });
  child.on("error", (err) => console.error(`Brave failed to open container: ${err.message}`));
  child.unref();
}

/** Small CDP client: one WebSocket, one session per tab. */
export class Cdp {
  #ws;
  #n = 0;
  #wait = new Map();
  #subs = new Set();
  #end = new Set();
  closed = false;
  static async connect(url) {
    const c = new Cdp();
    const ws = (c.#ws = new WebSocket(url));
    await new Promise((r, j) => {
      const no = () => j(new Error("No connection to the browser"));
      ws.onopen = r;
      ws.onerror = no;
      setTimeout(no, 5000).unref();
    });
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.id) {
        const w = c.#wait.get(d.id);
        c.#wait.delete(d.id);
        if (w) d.error ? w.j(new Error(d.error.message)) : w.r(d.result);
      } else for (const f of c.#subs) f(d);
    };
    ws.onclose = (e) => {
      c.closed = true;
      const why = new Error(e.reason || "The browser was closed");
      for (const w of c.#wait.values()) w.j(why);
      c.#wait.clear();
      for (const f of c.#end) f();
    };
    return c;
  }
  send(method, params = {}, sessionId, ms = 15000) {
    return new Promise((r, j) => {
      if (this.closed) return j(new Error("The browser was closed or the agent is paused"));
      const id = ++this.#n;
      const t = setTimeout(() => {
        this.#wait.delete(id);
        j(new Error(`${method}: no answer within ${ms / 1000} s`));
      }, ms);
      this.#wait.set(id, {
        r: (v) => {
          clearTimeout(t);
          r(v);
        },
        j: (e) => {
          clearTimeout(t);
          j(e);
        },
      });
      this.#ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  on(f) {
    this.#subs.add(f);
    return () => this.#subs.delete(f);
  }
  onclose(f) {
    this.closed ? f() : this.#end.add(f);
  }
  close() {
    this.closed = true;
    this.#ws.close();
  }
}
