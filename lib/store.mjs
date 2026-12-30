// Registry of programs and accounts. Lives outside the repo (~/.hunt-browser), next to the browser profile with the logins.
// registry.json never holds passwords, cookies or tokens. (sessions.json, written by the service, does hold session cookies.)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const HOME = process.env.HUNT_HOME || path.join(os.homedir(), ".hunt-browser");
/** Optional JSON file with programs that must always go through one proxy, for example to add a required header. See README. */
export const PROGRAMS_FILE = process.env.HUNT_PROGRAMS || null;
const FILE = path.join(HOME, "registry.json");

export class HbError extends Error {}
export const fail = (msg) => {
  throw new HbError(msg);
};

// An account's color is also the color of its tabs. Assigned in this order (a, b, c, ...). Brave only has five shades for
// tabs and picks the nearest, so the first five look the same in the tab strip as in the sidebar.
export const COLORS = ["#E24B4A", "#1D9E75", "#BA7517", "#7F77DD", "#D4537E", "#378ADD", "#0B93A8", "#8B5A2B"];

/** Readable text color on top of an account color. */
export const onColor = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => (parseInt(hex.slice(i, i + 2), 16) / 255) ** 2.2);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.3 ? "#171b1c" : "#ffffff";
};

const SLUG = /^[a-z0-9][a-z0-9-]{0,30}$/;
export const slug = (s, what) => (SLUG.test(s || "") ? s : fail(`${what} "${s ?? ""}": use lowercase letters, digits and -`));
const DOMAIN = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
export function cleanDomains(list) {
  return [...new Set((list || []).map((d) => String(d).trim().toLowerCase().replace(/^\*\./, "")).filter(Boolean))].map((d) => {
    if (!DOMAIN.test(d)) fail(`"${d}" is not a domain. Write it like: example.com`);
    if (!d.includes(".") && d !== "localhost") fail(`"${d}" is too broad for a scope`);
    return d;
  });
}

/** { programs, proxy } from the shared file. A missing or broken file is an error: silently skipping a required proxy is not an option. */
function shared() {
  if (!PROGRAMS_FILE) return { programs: {}, proxy: null };
  let all;
  try {
    all = JSON.parse(fs.readFileSync(PROGRAMS_FILE, "utf8"));
  } catch (e) {
    fail(`Cannot read ${PROGRAMS_FILE}: ${e.message}`);
  }
  const programs = Object.fromEntries(Object.entries(all).filter(([k]) => !k.startsWith("_")));
  if (Object.keys(programs).length && !all._proxy?.address) fail(`${PROGRAMS_FILE} needs "_proxy": { "address": "host:port" }`);
  return { programs, proxy: all._proxy ? parseProxy(all._proxy.address, all._proxy.pin) : null };
}

export function load() {
  let reg = { mail: null, programs: {} };
  try {
    reg = { ...reg, ...JSON.parse(fs.readFileSync(FILE, "utf8")) };
  } catch (e) {
    if (e.code !== "ENOENT") fail(`${FILE} is damaged: ${e.message}`);
  }
  return reg;
}

export function save(reg) {
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  writeSafely(FILE, JSON.stringify(reg, null, 1));
}
/** Replaces a file in one go, so nobody ever reads half of it. */
export function writeSafely(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  // Windows refuses this for a moment while another process reads the file.
  for (let n = 0; ; n++)
    try {
      return fs.renameSync(tmp, file);
    } catch (e) {
      if (n === 20 || !["EPERM", "EBUSY", "EACCES"].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
}

/** Program with its scope. If the shared programs file lists it, those domains apply and its proxy is mandatory. */
export function program(name, reg = load()) {
  const own = Object.hasOwn(reg.programs, name) ? reg.programs[name] : null;
  const file = shared();
  const px = Object.hasOwn(file.programs, name) ? file.programs[name] : null;
  if (!own)
    fail(`Program "${name}" does not exist yet. Create it with: hb new ${name} a b --url https://... --domains example.com`);
  return {
    name,
    url: own.url || null,
    accounts: own.accounts || {},
    rules: own.rules || {},
    proxy: px ? file.proxy : null,
    domains: cleanDomains(px ? px.domains : own.domains),
    exclude: cleanDomains(px ? px.exclude : own.exclude),
  };
}
export const programNames = (reg = load()) => Object.keys(reg.programs).sort();

export function account(ref, reg = load()) {
  const [p, a, rest] = (typeof ref === "string" ? ref : "").split("/");
  if (!p || !a || rest !== undefined) fail(`Write an account as program/label, for example acme/a (got: "${ref ?? ""}")`);
  const prog = program(slug(p, "Program"), reg);
  if (!Object.hasOwn(prog.accounts, slug(a, "Account")))
    fail(`${p}/${a} does not exist. Available: ${Object.keys(prog.accounts).join(", ") || "no accounts yet"}`);
  return { ref: `${p}/${a}`, label: a, program: prog, container: `${p}/${a}`, ...prog.accounts[a] };
}

export function alias(mail, prog, label) {
  if (!mail) return null;
  const [user, host] = mail.split("@");
  return `${user}+${prog}-${label}@${host}`;
}

export function setMail(mail) {
  if (!/^[^\s@+]+@[^\s@]+\.[^\s@]+$/.test(mail || "")) fail("Give a plain address without +, for example you@example.com");
  const reg = load();
  reg.mail = mail;
  save(reg);
}

export function create(name, labels, { url, domains, exclude, role } = {}) {
  const reg = load();
  slug(name, "Program");
  labels.forEach((l) => slug(l, "Account"));
  if (url) {
    try {
      if (!/^https?:$/.test(new URL(url).protocol)) throw 0;
    } catch {
      fail(`"${url}" is not a valid http(s) URL`);
    }
  }
  const inFile = Object.hasOwn(shared().programs, name);
  if (inFile && domains?.length) fail(`${name} is defined in ${PROGRAMS_FILE}; change its domains there`);
  const p = Object.hasOwn(reg.programs, name) ? reg.programs[name] : { url: null, domains: [], exclude: [], accounts: {} };
  if (url) p.url = url;
  if (domains?.length) p.domains = cleanDomains(domains);
  if (exclude?.length) p.exclude = cleanDomains(exclude);
  if (!inFile && !p.domains.length)
    fail(`Give the scope, for example: --domains example.com. Without a scope hunt-browser sends no requests.`);
  const made = [];
  for (const l of labels) {
    if (Object.hasOwn(p.accounts, l)) {
      if (role) p.accounts[l].role = role;
      continue;
    }
    const used = Object.values(p.accounts).map((a) => a.color);
    p.accounts[l] = {
      alias: alias(reg.mail, name, l),
      role: role || "",
      color: COLORS.find((c) => !used.includes(c)) || COLORS[used.length % COLORS.length],
      created: new Date().toISOString().slice(0, 10),
    };
    made.push(l);
  }
  reg.programs[name] = p;
  save(reg);
  return made;
}

/** Changes fields of an account (role, alias, ready). */
export function update(ref, fields) {
  account(ref);
  const [p, a] = ref.split("/"),
    reg = load();
  for (const k of ["role", "alias"]) if (typeof fields[k] === "string") reg.programs[p].accounts[a][k] = fields[k].slice(0, 200);
  if (typeof fields.ready === "boolean") reg.programs[p].accounts[a].ready = fields.ready;
  save(reg);
}
export function remove(ref) {
  account(ref);
  const reg = load(),
    [p, a] = ref.split("/");
  delete reg.programs[p].accounts[a];
  if (!Object.keys(reg.programs[p].accounts).length) delete reg.programs[p];
  save(reg);
}
/** What the program's own rules say. `automation`: may tools and AI be used? `rate`: requests per second. `headers`: on every request we send. */
export function setRules(name, { automation: may, rate, headers = {}, note } = {}) {
  program(slug(name, "Program"));
  const reg = load(),
    rules = { ...reg.programs[name].rules };
  if (may !== undefined)
    rules.automation = ["yes", "no"].includes(may) ? may : fail("Write --automation yes, or --automation no");
  if (rate !== undefined) {
    if (!(Number(rate) >= 0.05 && Number(rate) <= 1000)) fail("Write --rate as requests per second, for example --rate 2");
    rules.rate = Number(rate);
  }
  for (const [k, v] of Object.entries(headers)) {
    if (!/^[\w-]{1,80}$/.test(k) || !/^[\x20-\x7e]{1,200}$/.test(v)) fail(`"${k}: ${v}" is not a header we can send`);
    if (/cookie|authorization|token|secret|key/i.test(k))
      fail("Only headers that a program asks for, such as your username. No logins");
    rules.headers = { ...rules.headers, [k]: v };
  }
  if (note !== undefined) rules.note = String(note).slice(0, 500);
  reg.programs[name].rules = rules;
  save(reg);
  return rules;
}
/** Stops when the rules forbid tools. With `sure` it also stops when nobody has noted what they say. */
export function automation(prog, sure = false) {
  const may = prog.rules?.automation;
  if (may === "no") fail(`The rules of ${prog.name} do not allow automated requests or AI (hb rules ${prog.name})`);
  if (sure && may !== "yes")
    fail(
      `Nobody has noted yet whether the rules of ${prog.name} allow automated requests and AI. Ask the human to check that. After their yes, one of you notes it with: hb rules ${prog.name} --automation yes`,
    );
}
export const setting = (name, reg = load()) => reg.settings?.[name];
export function setSetting(name, value) {
  const reg = load();
  (reg.settings ??= {})[name] = value;
  save(reg);
}
function parseProxy(address, pin) {
  const m = /^([a-z0-9.-]+):(\d{1,5})$/i.exec(address);
  if (!m || +m[2] < 1 || +m[2] > 65535) fail("Write a proxy as host:port, for example 127.0.0.1:8080");
  if (pin && !/^[A-Za-z0-9+/]{43}=$/.test(pin)) fail("The pin is a base64 SHA-256 (44 characters)");
  return { address, host: m[1], port: +m[2], ...(pin ? { pin } : {}) };
}
export const setProxy = (address, pin) => setSetting("proxy", address ? parseProxy(address, pin) : null);
/** Proxy for a program: the mandatory one from the shared file, else the one from `hb proxy`, else none. */
export const proxyFor = (prog, reg = load()) => prog.proxy || setting("proxy", reg) || null;

const under = (host, list) => list.some((d) => host === d || host.endsWith("." + d));
/** The only place that decides whether a request may leave. Returns null if it may, else the reason. */
export function outOfScope(prog, url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return "not a valid URL";
  }
  if (!/^https?:$/.test(u.protocol)) return `protocol ${u.protocol} is not allowed`;
  if (u.username || u.password) return "a URL with credentials is not allowed";
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (under(host, prog.exclude)) return `${host} is excluded in ${prog.name}`;
  if (!under(host, prog.domains)) return `${host} is outside the scope of ${prog.name}`;
  return null;
}

const SECRET =
  /\b(?:[Bb]earer|[Bb]asic) +(?=\d|[\w.~+/=-]+[\dA-Z])[\w.~+/=-]{8,}|eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*|\b(?:gh[pousr]_|github_pat_|sk-|xox[abposr]-)[\w-]{16,}/g;
const FIELD =
  /("(?:[\w-]*(?:token|secret|password|passwd|api[_-]?key|session(?:_?id)?|csrf|jwt|cookie|authorization|x-auth[\w-]*))"\s*:\s*")([^"]{6,})(")/gi;
const COOKIE = /^((?:set-)?cookie: *).+$/gim;
const PARAM = /((?:^|[?&#])(?:[\w-]*(?:token|secret|password|key|code|session|sig|signature|state))=)[^&#\s"]+/gim;
/** Removes tokens from text before it reaches the terminal, a report or the log. A safety net, not a guarantee. */
export const redact = (s) =>
  String(s)
    .replace(SECRET, "[redacted]")
    .replace(COOKIE, "$1[redacted]")
    .replace(FIELD, "$1[redacted]$3")
    .replace(PARAM, "$1[redacted]");

export function log(entry) {
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  fs.appendFileSync(path.join(HOME, "log.jsonl"), JSON.stringify({ t: new Date().toISOString(), ...entry }) + "\n", {
    mode: 0o600,
  });
}
