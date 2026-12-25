// Starts the one Brave window and finds it again. Only the service (service.mjs) uses this.
// Brave does not set navigator.webdriver with a fixed debugging port; we do not change or hide anything ourselves.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { sleep } from "./cdp.mjs";
import { debloatBrowser, debloatProfile } from "./debloat.mjs";
import { braveBinary, findBravePid, launchBrave, setMode } from "./platform.mjs";
import { HOME, fail, load, program, programNames, proxyFor, setting } from "./store.mjs";

export const PROFILE = path.join(HOME, "brave");
const EXT_SRC = path.join(import.meta.dirname, "..", "ext"),
  EXT = path.join(HOME, "ext");
export const EXT_ID = "pmgajpjimnpkombcemegkpjgfmkaifin"; // follows from "key" in ext/manifest.json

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
    if (via) rules.push([p.domains, via.address, p.exclude]);
  }
  // No DIRECT fallback: if the proxy goes away, nothing reaches the target.
  return `function under(h,l){for(var i=0;i<l.length;i++)if(h===l[i]||h.slice(-l[i].length-1)==="."+l[i])return true;return false}
function FindProxyForURL(u,h){h=h.toLowerCase().replace(/\\.$/,"");var r=${JSON.stringify(rules)};for(var i=0;i<r.length;i++)if(under(h,r[i][0])&&!under(h,r[i][2]))return"PROXY "+r[i][1];return"DIRECT"}`;
}
/** The debugging port never goes through a proxy: that would lead around the rule that keeps web pages away from it. */
export const notThrough = (script, port) =>
  script.replace("FindProxyForURL(u,h){", (start) => `${start}if(/^[^:]+:\\/\\/[^/]*:${port}(\\/|$)/.test(u))return "DIRECT";`);
/** The proxy certificates Brave accepts, as one string. */
export const pins = (reg = load()) =>
  [
    ...new Set(
      programNames(reg)
        .map((n) => proxyFor(program(n, reg), reg)?.pin)
        .filter(Boolean),
    ),
  ].join(",");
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
  installSidebar(config);
}
/** Puts our sidebar where Brave loads it from. Returns whether that changed anything. */
export function installSidebar(config) {
  const text = `const HB = ${JSON.stringify(config)};\n`,
    same = (f, want) => {
      try {
        return fs.readFileSync(path.join(EXT, f)).equals(want);
      } catch {
        return false;
      }
    };
  if (
    same("config.js", Buffer.from(text)) &&
    fs.readdirSync(EXT_SRC).every((f) => same(f, fs.readFileSync(path.join(EXT_SRC, f))))
  )
    return false;
  fs.rmSync(EXT, { recursive: true, force: true });
  fs.cpSync(EXT_SRC, EXT, { recursive: true });
  setMode(EXT, 0o700);
  fs.writeFileSync(path.join(EXT, "config.js"), text, { mode: 0o600 });
  return true;
}
function missingBrave() {
  if (process.env.HUNT_BRAVE) return `Brave was not found at HUNT_BRAVE (${process.env.HUNT_BRAVE}).`;
  return "Brave was not found. Install it from https://brave.com (1.95 or newer), or set HUNT_BRAVE to its binary. Snap and Flatpak builds are not supported because their sandbox cannot reach the profile folder.";
}
export async function launch(config) {
  const bin = braveBinary();
  if (!bin) fail(missingBrave());
  for (let i = 0; i < 20 && pid(); i++) await sleep(150); // just closed: wait until it is really gone
  if (pid()) fail("A hunt-browser window is open that hb cannot control. Quit it yourself and try again.");
  prepare(config);
  const port = await freePort(),
    script = pac(),
    pin = pins();
  const extra = process.env.HUNT_BRAVE_ARGS ? JSON.parse(process.env.HUNT_BRAVE_ARGS) : [],
    RULES = "--host-resolver-rules=";
  // Pages must not reach the debugging port: it lists the tabs of every account.
  const rules = [`MAP *:${port} ~NOTFOUND`, ...extra.filter((a) => a.startsWith(RULES)).map((a) => a.slice(RULES.length))];
  const args = [
    `--user-data-dir=${PROFILE}`,
    `--remote-debugging-port=${port}`,
    "--no-first-run",
    "--no-default-browser-check",
    `--load-extension=${EXT}`,
    `--proxy-pac-url=data:application/x-ns-proxy-autoconfig;base64,${Buffer.from(notThrough(script, port)).toString("base64")}`,
    ...(pin ? [`--ignore-certificate-errors-spki-list=${pin}`] : []),
    RULES + rules.join(","),
    ...extra.filter((a) => !a.startsWith(RULES)),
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
    const id = v && pid();
    if (id) return { port, pid: id, ws: v.webSocketDebuggerUrl, version: v.Browser, pac: script, pins: pin };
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
