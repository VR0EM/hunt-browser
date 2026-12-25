#!/usr/bin/env node
// hunt-browser: one Brave window with all your test accounts. See: hb help, or README.md
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as S from "./lib/store.mjs";
import { sleep } from "./lib/brave.mjs";
import { ask, endpoint } from "./lib/service.mjs";

const [cmd = "status", ...raw] = process.argv.slice(2);
const tty = process.stdout.isTTY;
const paint = (hex, s) => {
  if (!tty) return s;
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return `\x1b[48;2;${r};${g};${b}m\x1b[${S.onColor(hex) === "#ffffff" ? 97 : 30};1m${s}\x1b[0m`;
};
const dim = (s) => (tty ? `\x1b[2m${s}\x1b[0m` : s),
  bold = (s) => (tty ? `\x1b[1m${s}\x1b[0m` : s);
const print = (...a) => console.log(...a);
const VALUE = new Set(["url", "domains", "exclude", "role", "data", "header", "max", "out", "pin"]);
function parse(argv) {
  const pos = [],
    flags = { header: [] };
  for (let i = 0; i < argv.length; i++) {
    const m = argv[i].match(/^--([a-z]+)(?:=(.*))?$/s);
    if (!m) {
      pos.push(argv[i]);
      continue;
    }
    const v = VALUE.has(m[1]) ? (m[2] ?? argv[++i] ?? S.fail(`--${m[1]} needs a value`)) : true;
    m[1] === "header" ? flags.header.push(v) : (flags[m[1]] = v);
  }
  return { pos, flags };
}
const list = (s) => (s ? s.split(",") : undefined);
const headers = (arr) =>
  Object.fromEntries(
    arr.map((h) => {
      const i = h.indexOf(":");
      return i > 0 ? [h.slice(0, i).trim(), h.slice(i + 1).trim()] : S.fail(`Write --header "Name: value"`);
    }),
  );
/** "acme" = all accounts of acme, "acme/a" = one account. */
const resolve = (ref) =>
  ref?.includes("/")
    ? [S.account(ref)]
    : Object.keys(S.program(S.slug(ref, "Program")).accounts).map((a) => S.account(`${ref}/${a}`));
const each = async (refs, f) => {
  const accts = (refs.length ? refs : S.fail("Which account? For example acme/a, or acme for all")).flatMap(resolve);
  await Promise.all(accts.map(f));
};

// Resolves @playwright/cli's JS entry from its package.json so we run it with node on every platform (avoiding .cmd on Windows).
function playwrightCli() {
  const dir = path.join(import.meta.dirname, "node_modules", "@playwright", "cli");
  try {
    const { bin } = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    const rel = typeof bin === "string" ? bin : bin?.["playwright-cli"];
    const entry = rel && path.resolve(dir, rel);
    return entry && fs.existsSync(entry) ? entry : null;
  } catch {
    return null;
  }
}

// These commands print cookies, tokens or login headers. Those do not belong in a chat or log.
const LEAKY = /^(cookie-(list|get)|(local|session)storage-(list|get)|state-save|request|request-headers|response-headers)$/;
async function pw(acct, args) {
  if (LEAKY.test(args.find((x) => !x.startsWith("-")) || "") && process.env.HUNT_SHOW_SECRETS !== "1")
    S.fail(`That command prints cookies or tokens of ${acct.ref}. Use hb net or hb as. Really needed? Set HUNT_SHOW_SECRETS=1.`);
  const url = await endpoint(acct.ref);
  const st = await ask("state"),
    it = st.programs.flatMap((p) => p.accounts).find((a) => a.ref === acct.ref);
  if (!it.tabs) await ask("open", { ref: acct.ref });
  const cwd = path.join(S.HOME, "work"),
    cli = playwrightCli(),
    name = acct.ref.replace("/", "-");
  if (!cli) S.fail(`The Playwright CLI is missing. Run: npm --prefix "${import.meta.dirname}" ci --ignore-scripts`);
  fs.mkdirSync(path.join(cwd, ".playwright"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(cwd, ".playwright", "cli.config.json"),
    JSON.stringify({
      filePaths: "absolute",
      codegen: "none",
      redactUrlParams: ["access_token", "id_token", "refresh_token", "token", "code", "state"],
    }),
  );
  const run = (a, stdio) =>
    spawnSync(process.execPath, [cli, `-s=${name}`, ...a], {
      cwd,
      stdio,
      encoding: "utf8",
      timeout: 90000,
      windowsHide: stdio !== "inherit",
    });
  // After a pause or restart the old link is dead; then we attach again.
  const now = `${new URL(url).port}:${st.epoch}`,
    mark = path.join(cwd, `${name}.attached`),
    known = (() => {
      try {
        return fs.readFileSync(mark, "utf8");
      } catch {
        return "";
      }
    })();
  if (known !== now) {
    run(["detach"], "ignore");
    const r = run(["attach", `--cdp=${url}`], "pipe");
    if (r.error || r.status)
      S.fail(
        `Playwright could not attach: ${(r.error?.message || (r.stdout || "") + (r.stderr || "")).replaceAll(url, "[address]").slice(0, 400)}`,
      );
    fs.writeFileSync(mark, now, { mode: 0o600 });
  }
  const r = run(args, "inherit");
  if (r.error || r.status) {
    fs.rmSync(mark, { force: true });
    process.exitCode = r.status || 1;
  }
}
function show(r, full) {
  if (r.error) return print(`  ${r.error}`);
  print(dim(`  ${r.method} ${S.redact(r.asked)}`));
  print(
    `  ${bold(r.status)}  ${r.type || "no type"}  ${r.length} chars  ${r.ms} ms${r.auth?.length ? `  with ${r.auth.join(", ")}` : ""}${r.redirected ? `  ended at ${S.redact(r.url)}` : ""}`,
  );
  const b = S.redact(r.body);
  print(
    (full ? b : b.slice(0, 700))
      .split("\n")
      .map((l) => "  " + l)
      .join("\n") + (!full && b.length > 700 ? dim(`\n  ... ${b.length - 700} more chars (--full)`) : ""),
  );
}

const HELP = `hunt-browser: one Brave window with all your test accounts

  hb                                  overview
  hb ui                               open Brave with the sidebar      (hb stop closes everything)
  hb mail you@example.com             address the aliases are made from

  hb new acme a b --url https://app.example.com --domains example.com [--exclude ...] [--role editor]
  hb login acme/a [url]               show the tab and pause the agent; a human logs in and clicks "Done logging in"
  hb open acme | acme/a [url]         open a tab in that account
  hb front acme/a   hb close acme/a   bring to front, close tabs (login stays)
  hb rm acme/a --yes                  remove an account and its login for good
  hb proxy 127.0.0.1:8080 | off       proxy for all in-scope domains (Burp, Caido; --pin for their certificate)
  hb debloat on | off                 hide Brave's AI, Rewards, Wallet, VPN, News and ads in this profile only
  hb pause   hb restart               pause the agent; restart Brave with the same tabs and logins

  hb pw acme/a snapshot               any Playwright CLI command in that account (click, fill, screenshot, ...)
  hb cdp acme/a                       address for another CDP tool; it only sees this account
  hb net acme/a [seconds]             follow API requests (--reload reloads the app)
  hb as acme/b GET /api/x             one request as that account      (--auth --write --data --header --anon --full)
  hb diff acme a b GET /api/x         same request as a, b, ...        (--auth --anon)
  hb run acme <script> a b            your own tools from scripts/
  hb experiment file.mjs              show the plan of an experiment   (--go runs it, --out <dir> for the report)

  --auth adds the login headers the app itself uses. Requests outside the scope are refused.`;

const commands = {
  help: () => print(HELP),
  async status() {
    const reg = S.load(),
      names = S.programNames(reg);
    if (!names.length)
      return print("No programs yet. Start with: hb new acme a b --url https://app.example.com --domains example.com");
    const st = await ask("state", {}, { start: false }),
      live = new Map((st?.programs || []).flatMap((p) => p.accounts).map((a) => [a.ref, a]));
    print(
      !st?.running
        ? "Brave is closed. Open it with: hb ui"
        : st.login
          ? `A human is logging in to ${st.login}; the agent is paused`
          : st.paused
            ? "The agent is paused"
            : `Brave is open${st.stale ? ". The proxy setting changed: hb restart" : ""}`,
    );
    for (const n of names) {
      const p = S.program(n, reg),
        via = S.proxyFor(p, reg)?.address;
      print(
        `\n${bold(n)}  ${dim(p.domains.slice(0, 4).join(", ") + (p.domains.length > 4 ? ` and ${p.domains.length - 4} more` : "") + (via ? `  via ${via}` : ""))}`,
      );
      for (const l of Object.keys(p.accounts)) {
        const a = S.account(`${n}/${l}`, reg),
          x = live.get(a.ref);
        print(
          `  ${paint(a.color, ` ${l} `)} ${(a.ready ? "ready" : "log in").padEnd(7)} ${(a.role || "").padEnd(12)} ${a.alias || ""}  ${dim((x?.url || "").slice(0, 80))}`,
        );
      }
    }
    print();
  },
  mail: ({ pos }) => {
    S.setMail(pos[0]);
    print(`New accounts get an alias of ${pos[0]}`);
  },
  new: ({ pos: [name, ...labels], flags: f }) => {
    const made = S.create(name, labels.length ? labels : ["a", "b"], {
      url: f.url,
      domains: list(f.domains),
      exclude: list(f.exclude),
      role: f.role,
    });
    if (!made.length) print("Those accounts already existed; url and scope are updated.");
    for (const l of made) {
      const a = S.account(`${name}/${l}`);
      print(`${paint(a.color, ` ${l} `)} ${a.ref}  ${a.alias || "(no alias: set hb mail first)"}`);
    }
  },
  async ui() {
    const { sidebar } = await ask("start");
    print(
      sidebar && sidebar !== "open"
        ? "Brave is open. Click the Hunt icon to show the sidebar."
        : "Brave is open with the sidebar",
    );
  },
  async open({ pos }) {
    const url = /^https?:/.test(pos.at(-1) || "") ? pos.pop() : undefined;
    for (const a of (pos.length ? pos : S.fail("Which account? For example acme/a, or acme for all")).flatMap(resolve)) {
      await ask("open", { ref: a.ref, url });
      print(`${a.ref} open`);
    }
  },
  async login({ pos: [ref, url] }) {
    const a = S.account(ref);
    await ask("login", { ref: a.ref, url });
    print(`${a.ref} is waiting for a human to log in. The agent is paused until "Done logging in" is clicked in the sidebar.`);
  },
  async pause() {
    await ask("pause");
    print("The agent is paused. Only a human can continue, in the sidebar.");
  },
  close: ({ pos }) => each(pos, async (a) => print(`${a.ref}: ${(await ask("close", { ref: a.ref })).closed} tab(s) closed`)),
  front: ({ pos }) => each(pos, (a) => ask("show", { ref: a.ref })),
  async rm({ pos: [ref], flags }) {
    S.account(ref);
    if (!flags.yes) S.fail(`This removes ${ref} and its login from Brave. That cannot be undone. Sure? hb rm ${ref} --yes`);
    await ask("remove", { ref });
    print(`${ref} removed`);
  },
  async proxy({ pos: [address], flags }) {
    if (!address) return print(S.setting("proxy")?.address || "No proxy set");
    S.setProxy(address === "off" ? null : address, flags.pin);
    const st = await ask("state", {}, { start: false });
    if (st?.stale) await ask("restart");
    print(address === "off" ? "Proxy off" : `All in-scope domains go through ${address}`);
  },
  async debloat({ pos: [want] }) {
    if (!["on", "off"].includes(want)) S.fail("Write: hb debloat on, or hb debloat off");
    S.setSetting("debloat", want === "on");
    const st = await ask("state", {}, { start: false });
    if (st?.running) await ask("restart");
    print(want === "on" ? "Brave's extras are hidden in this profile" : "Brave's own defaults are back in this profile");
  },
  async restart() {
    await ask("restart");
    print("Brave was restarted");
  },
  async stop() {
    const st = await ask("state", {}, { start: false });
    if (st) await ask("quit");
    print(st?.running ? "Brave is closed; logins are kept" : "Brave was already closed");
  },
  async cdp({ pos: [ref] }) {
    print(await endpoint(S.account(ref).ref));
  },
  async net({ pos: [ref, sec = "10"], flags }) {
    const { Watcher } = await import("./lib/request.mjs");
    const w = await Watcher.start(S.account(ref));
    try {
      if (flags.reload) await w.reload();
      await sleep(Math.min(Number(sec) || 10, 120) * 1000);
    } finally {
      w.stop();
    }
    for (const r of w.requests)
      print(
        `${String(r.status || "...").padEnd(4)}${r.method.padEnd(7)}${S.redact(r.url)}${r.op ? `  (${r.op})` : ""}${r.auth.length ? dim(`  ${r.auth.join(", ")}`) : ""}`,
      );
    print(dim(`${w.requests.length} requests in scope`));
  },
  async as({ pos: [ref, method, url], flags: f }) {
    if (!url) [method, url] = ["GET", method];
    const { send } = await import("./lib/request.mjs");
    const a = S.account(ref);
    const h = headers(f.header);
    if (f.data && !Object.keys(h).some((k) => /^content-type$/i.test(k))) h["Content-Type"] = "application/json";
    const r = await send(a, url, { method, body: f.data, headers: h, auth: f.auth, anon: f.anon, write: f.write });
    print(`${paint(f.anon ? "#555555" : a.color, ` ${r.who} `)}`);
    show(r, f.full);
    if (r.error) process.exitCode = 1;
  },
  async diff({ pos: [name, ...rest], flags: f }) {
    const { compare } = await import("./lib/request.mjs");
    const url = rest.pop();
    const method = /^[A-Z]+$/.test(rest.at(-1) || "") ? rest.pop() : "GET";
    const accts = rest.map((l) => S.account(`${name}/${l}`));
    const out = await compare(accts, url, { method, anon: f.anon, auth: f.auth, headers: headers(f.header) });
    out.forEach((r, i) => {
      print(
        `\n${paint(r.anon ? "#555555" : accts[i].color, ` ${r.who} `)} ${i ? bold((r.verdict.leak ? "! " : "") + r.verdict.text) : "owner"}`,
      );
      show(r, f.full);
    });
  },
  async experiment({ pos: [file], flags: f }) {
    const { command } = await import("./lib/experiment.mjs");
    process.exitCode = await command(file, { go: !!f.go, out: f.out, print, bold, dim, paint });
  },
  async run({ pos: [name, script, ...labels], flags }) {
    const dir = path.join(import.meta.dirname, "scripts");
    const have = fs
      .readdirSync(dir)
      .filter((x) => x.endsWith(".mjs"))
      .map((x) => x.slice(0, -4));
    if (!have.includes(script)) S.fail(`Pick a script: ${have.join(", ")}`);
    const m = await import(pathToFileURL(path.join(dir, `${script}.mjs`)).href);
    const R = await import("./lib/request.mjs");
    await m.default({
      program: S.program(name),
      accounts: labels.map((l) => S.account(`${name}/${l}`)),
      flags,
      ...R,
      redact: S.redact,
      print,
    });
  },
};
try {
  if (cmd === "pw")
    await pw(S.account(raw[0]), raw.slice(1)); // everything after the account goes to Playwright unchanged
  else {
    const f = Object.hasOwn(commands, cmd) ? commands[cmd] : S.fail(`Unknown command "${cmd}". See: hb help`);
    await f(parse(raw));
  }
} catch (e) {
  console.error(e instanceof S.HbError || !process.env.HUNT_DEBUG ? e.message : e);
  process.exitCode = 1;
}
if (["as", "diff", "run", "experiment"].includes(cmd)) await (await import("./lib/request.mjs")).done();
process.exit();
