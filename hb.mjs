#!/usr/bin/env node
// hunt-browser: one Brave window with all your test accounts. See: hb help, or README.md
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { begin, describe, recent } from "./lib/activity.mjs";
import * as B from "./lib/brave.mjs";
import * as S from "./lib/store.mjs";
import { sleep } from "./lib/cdp.mjs";
import { ask, endpoint } from "./lib/client.mjs";
import { graphql } from "./lib/graphql.mjs";

const [first = "status", ...raw] = process.argv.slice(2);
const cmd = { "-h": "help", "--help": "help", "-v": "version", "--version": "version" }[first] || first;
const tty = process.stdout.isTTY;
const paint = (hex, s) => {
  if (!tty) return s;
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return `\x1b[48;2;${r};${g};${b}m\x1b[${S.onColor(hex) === "#ffffff" ? 97 : 30};1m${s}\x1b[0m`;
};
const dim = (s) => (tty ? `\x1b[2m${s}\x1b[0m` : s),
  bold = (s) => (tty ? `\x1b[1m${s}\x1b[0m` : s);
const print = (...a) => console.log(...a);
const VALUE = new Set([
    "url",
    "domains",
    "exclude",
    "role",
    "data",
    "header",
    "max",
    "out",
    "pin",
    "session",
    "for",
    "automation",
    "rate",
    "note",
  ]),
  SWITCH = new Set(["anon", "auth", "follow", "full", "go", "help", "reads", "reload", "write", "yes"]),
  LIST = new Set(["domains", "exclude"]);
function parse(argv, any) {
  const pos = [],
    flags = { header: [] };
  for (let i = 0; i < argv.length; i++) {
    const m = argv[i].match(/^--([a-z]+)(?:=(.*))?$/s);
    if (!m) {
      pos.push(argv[i]);
      continue;
    }
    if (!any && !VALUE.has(m[1]) && !SWITCH.has(m[1])) S.fail(`Unknown option --${m[1]}. See: hb help`);
    const v = VALUE.has(m[1]) ? (m[2] ?? argv[++i] ?? S.fail(`--${m[1]} needs a value`)) : true;
    if (m[1] === "header") flags.header.push(v);
    else flags[m[1]] = LIST.has(m[1]) && flags[m[1]] ? `${flags[m[1]]},${v}` : v;
  }
  return { pos, flags };
}
const OPEN = "= Without a login you get this too. It is meant for everyone, or open to everyone by mistake.";
const list = (s) => (s ? s.split(",") : undefined);
const headers = (arr) =>
  Object.fromEntries(
    arr.map((h) => {
      const i = h.indexOf(":");
      return i > 0 ? [h.slice(0, i).trim(), h.slice(i + 1).trim()] : S.fail(`Write --header "Name: value"`);
    }),
  );
/** What to send along: the text itself, or @file. */
const data = (s) => {
  if (!s?.startsWith("@")) return s;
  try {
    return fs.readFileSync(s.slice(1), "utf8");
  } catch (e) {
    S.fail(`Cannot read ${s.slice(1)}: ${e.message}`);
  }
};
/** --reads: you say that this stored GraphQL query only reads. A text that holds a mutation is still refused. */
const promised = (f, body) =>
  f.reads ? new Map((graphql(body)?.name || "").split("+").map((name) => [name, "query"])) : undefined;
/** The headers from the command line. Data is JSON, unless you say otherwise. */
const headersFor = (f) => {
  const h = headers(f.header);
  if (f.data && !Object.keys(h).some((k) => /^content-type$/i.test(k))) h["Content-Type"] = "application/json";
  return h;
};
/** "acme" = all accounts of acme, "acme/a" = one account. */
const resolve = (ref) =>
  ref?.includes("/")
    ? [S.account(ref)]
    : Object.keys(S.program(S.slug(ref, "Program")).accounts).map((a) => S.account(`${ref}/${a}`));
const each = async (refs, f) => {
  const accts = (refs.length ? refs : S.fail("Which account? For example acme/a, or acme for all")).flatMap(resolve);
  await Promise.all(accts.map(f));
};

function show(r, full) {
  if (r.error) return print(`  ${r.error}`);
  print(dim(`  ${r.method} ${S.redact(r.asked)}${r.op ? `  (${r.op.replace(/[^\w.+-]/g, "")})` : ""}`));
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

  hb new acme a b --url https://app.example.com --domains example.com,example.org
                                      (--exclude <domains>, --role editor; run it again to change these)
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
  hb diff acme a b GET /api/x         same request as a, b, ...        (--auth --anon --data --header --full)
  hb run acme sweep a b               what a's app asks when it loads, repeated as b (--auth --anon --max 40)
  hb run acme record a b              click through a's app; then all of that repeated as b (Enter or --for 60 ends the recording)
                                      both repeat only what reads: GET, and GraphQL queries
                                      (--session /api/me: an address that shows who is logged in)
  hb run acme <script> a b            your own script from scripts/
  hb experiment file.mjs              show the plan of an experiment   (--go runs it, --out <dir> for the report)
  hb results acme | acme/3 | acme/3 7 what sweep and record found: the runs, one run, one result   (--full shows the answers)
  hb log [acme]                       what the AI, hb and you did      (--follow keeps going, --max 50)
  hb rules acme                       what the program allows          (--automation yes|no --rate 2 --header "X-Name: me" --note "...")
  hb mcp                              gives an AI program these tools over MCP; see "Using it with an AI agent" in the README
  hb version

  --data takes the text itself, or @file. --reads (diff): you say that this stored GraphQL query only reads.
  --auth adds the login headers the app itself uses; it needs an open tab of the app. Requests outside the scope are refused.`;

/** Only say that Brave is closed when it is. */
const closed = (text) =>
  B.pid() ? "A hunt-browser window is open that hb cannot control. Quit it yourself, then open it again with: hb ui" : text;

const commands = {
  help: () => print(HELP),
  version: () => print(JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "package.json"), "utf8")).version),
  async status() {
    const reg = S.load(),
      names = S.programNames(reg);
    if (!names.length)
      return print("No programs yet. Start with: hb new acme a b --url https://app.example.com --domains example.com");
    const st = await ask("state", {}, { start: false }),
      live = new Map((st?.programs || []).flatMap((p) => p.accounts).map((a) => [a.ref, a]));
    print(
      !st?.running
        ? closed("Brave is closed. Open it with: hb ui")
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
    if (!made.length) print("Those accounts already existed; what you gave is updated.");
    for (const l of made) {
      const a = S.account(`${name}/${l}`);
      print(`${paint(a.color, ` ${l} `)} ${a.ref}  ${a.alias || "(no alias: set hb mail first)"}`);
    }
  },
  async ui() {
    const { sidebar } = await ask("start");
    print(
      sidebar && sidebar !== "open"
        ? "Brave is open. Click the hunt-browser icon to show the sidebar."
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
    print(st?.running ? "Brave is closed; logins are kept" : closed("Brave was already closed"));
  },
  async cdp({ pos: [ref] }) {
    print(await endpoint(S.account(ref).ref));
  },
  async net({ pos: [ref, sec = "10"], flags }) {
    const { Watcher } = await import("./lib/index.mjs");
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
    if (!w.requests.length && !flags.reload) print("Nothing happened in the app. Use it meanwhile, or add --reload.");
  },
  async as({ pos: [ref, method, url], flags: f }) {
    if (!url) [method, url] = ["GET", method || S.fail("Which address? For example: hb as acme/a GET /api/me")];
    const { send } = await import("./lib/request.mjs");
    const a = S.account(ref);
    const r = await send(a, url, {
      method,
      body: data(f.data),
      headers: headersFor(f),
      auth: f.auth,
      anon: f.anon,
      write: f.write,
    });
    print(`${paint(f.anon ? "#555555" : a.color, ` ${r.who} `)}`);
    show(r, f.full);
    if (f.auth && !f.anon && !r.auth.length) print(dim("No login headers found: is a tab of the app open in this account?"));
    if (r.error) process.exitCode = 1;
  },
  async diff({ pos: [name, ...rest], flags: f }) {
    const { compare, sign } = await import("./lib/index.mjs");
    const url = rest.pop();
    const method = /^([A-Z]+|get|head|options)$/.test(rest.at(-1) || "") ? rest.pop().toUpperCase() : "GET";
    const accts = rest.map((l) => S.account(`${name}/${l}`));
    const body = data(f.data);
    const out = await compare(accts, url, {
      method,
      body,
      kinds: promised(f, body),
      anon: f.anon,
      auth: f.auth,
      headers: headersFor(f),
    });
    out.forEach((r, i) => {
      print(
        `\n${paint(r.anon ? "#555555" : accts[i].color, ` ${r.who} `)} ${i ? bold(`${sign(r.verdict)} ${r.verdict.text}`.trim()) : "owner"}`,
      );
      show(r, f.full);
    });
    if (out.some((r) => r.verdict?.open)) print(`\n${OPEN}`);
  },
  async experiment({ pos: [file], flags: f }) {
    const { command } = await import("./lib/experiment.mjs");
    process.exitCode = await command(file, { go: !!f.go, out: f.out, print, bold, dim, paint });
  },
  async results({ pos: [what, nr], flags: f }) {
    const { detail, listRuns, loadRun, summary } = await import("./lib/runs.mjs");
    const [name, n] = (what || S.fail("Which program? For example: hb results acme")).split("/");
    S.program(S.slug(name, "Program"));
    if (n)
      return print(
        nr ? detail(loadRun(name, n), Number(nr), { full: f.full, most: Infinity }) : summary(loadRun(name, n), Infinity),
      );
    const runs = listRuns(name);
    print(
      runs.length
        ? runs.map((r) => summary(r, 0).split("\n").slice(0, 2).join("\n")).join("\n\n")
        : `Nothing yet. Try: hb run ${name} sweep a b`,
    );
  },
  async log({ pos: [name], flags: f }) {
    const program = name && S.program(S.slug(name, "Program")).name,
      most = Number(f.max) || 50,
      shown = new Map();
    const line = (e) => {
      const state = { busy: "...", failed: "failed", done: "" }[e.state],
        end = [state, e.done < e.total ? `${e.done} of ${e.total}` : "", e.result].filter(Boolean).join("  ");
      return `${dim(new Date(e.t).toLocaleString("sv"))}  ${e.by.padEnd(3)} ${[program ? "" : e.program, e.who]
        .filter(Boolean)
        .join("/")
        .padEnd(
          program ? 3 : 10,
        )} ${e.text}${e.times ? ` (${e.times}x)` : ""}${end ? `  ${dim(end)}` : ""}${e.run ? dim(`  hb results ${e.run}`) : ""}`;
    };
    for (let first = true; ; first = false) {
      for (const e of recent({ program, most })) {
        const now = `${e.state} ${e.times || 1}`;
        if (shown.get(e.id) !== now) print(line(e));
        shown.set(e.id, now);
      }
      if (first && !shown.size) print("Nothing happened yet");
      if (!f.follow) return;
      await sleep(500);
    }
  },
  rules({ pos: [name], flags: f }) {
    const change = { automation: f.automation, rate: f.rate, note: f.note, headers: headers(f.header) },
      any = f.automation || f.rate || f.note !== undefined || f.header.length,
      r = any ? S.setRules(name, change) : S.program(S.slug(name, "Program")).rules;
    print(
      `Automated requests and AI: ${r.automation || "not noted yet. Read the program's rules, then: hb rules " + name + " --automation yes"}`,
    );
    print(`Requests per second: ${r.rate && r.rate < 4 ? r.rate : "at most 4"}`);
    for (const [k, v] of Object.entries(r.headers || {})) print(`On every request that hb sends itself: ${k}: ${v}`);
    if (r.note) print(`Note: ${r.note}`);
  },
  async mcp() {
    const { serve } = await import("./lib/mcp.mjs");
    await serve();
  },
  async run({ pos: [name, script, ...labels], flags }) {
    const dir = path.join(import.meta.dirname, "scripts");
    const have = fs
      .readdirSync(dir)
      .filter((x) => x.endsWith(".mjs"))
      .map((x) => x.slice(0, -4));
    if (!have.includes(script)) S.fail(`Pick a script: ${have.join(", ")}`);
    const m = await import(pathToFileURL(path.join(dir, `${script}.mjs`)).href);
    const api = await import("./lib/index.mjs");
    await m.default({
      ...api, // first: it has a function program() too, and a script gets the program itself
      program: S.program(name),
      accounts: labels.map((l) => S.account(`${name}/${l}`)),
      flags,
      progress: (run) => told?.(api.progress(run)),
      redact: S.redact,
      print,
    });
  },
};
/** What the commands that touch an app do, in words for hb log and the sidebar. Null for the others. */
function story(args) {
  const { pos, flags } = args,
    [x, ...rest] = pos;
  const others = [...rest.slice(cmd === "run" ? 2 : 1), ...(flags.anon ? ["a visitor without a login"] : [])];
  if (cmd === "as") return { account: x, text: `Send ${rest.slice(-2).join(" ")}${flags.anon ? " without a login" : ""}` };
  if (cmd === "diff")
    return { account: `${x}/${rest[0]}`, text: `Compare ${rest.at(-1)} with ${rest.slice(1, -1).join(" and ")}` };
  if (cmd === "run")
    return {
      account: `${x}/${rest[1] ?? ""}`,
      text: `Run ${rest[0]}${others.length ? `, compared with ${others.join(" and ")}` : ""}`,
    };
  if (cmd === "experiment" && flags.go) return { text: `Run the experiment ${path.basename(x || "")}` };
  if (cmd === "open" || cmd === "close")
    return { account: x, text: cmd === "open" ? `Open ${rest[0] || "a tab"}` : "Close the tabs" };
  if (cmd === "login") return { account: x, text: "Ask you to log in" };
  return null;
}
let told = null; // adds to what we noted about this command
try {
  if (cmd === "pw") told = begin({ by: "hb", account: raw[0], text: describe(raw[1], raw.slice(2)) });
  if (cmd === "pw") {
    const { playwright } = await import("./lib/playwright.mjs");
    process.exitCode = (await playwright(S.account(raw[0]), raw.slice(1))).status; // everything after the account goes to Playwright unchanged
  } else {
    const f = Object.hasOwn(commands, cmd) ? commands[cmd] : S.fail(`Unknown command "${cmd}". See: hb help`),
      args = parse(raw, cmd === "run");
    const what = !args.flags.help && story(args);
    if (what) told = begin({ by: "hb", ...what });
    await (args.flags.help ? commands.help : f)(args);
  }
  told?.({ state: process.exitCode ? "failed" : "done" });
} catch (e) {
  told?.({ state: "failed", result: e.message });
  console.error(e instanceof S.HbError || !process.env.HUNT_DEBUG ? e.message : e);
  process.exitCode = 1;
}
if (["as", "diff", "run", "experiment", "mcp"].includes(cmd)) await (await import("./lib/index.mjs")).done();
process.stdout.write("", () => process.exit()); // on Windows a pipe may still be busy
