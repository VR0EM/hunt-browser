// Repeats what the owner's app asked, as the others, and says who gets the owner's data. Used by the scripts sweep and record.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AppCode } from "./appcode.mjs";
import { graphql, reads } from "./graphql.mjs";
import { Known, choose, kindOf } from "./normal.mjs";
import { compare, target } from "./request.mjs";
import { addResult, newRun, saveRun } from "./runs.mjs";
import { checkLogins } from "./session.mjs";
import { HOME, automation, fail, redact, writeSafely } from "./store.mjs";
import { Watcher } from "./watcher.mjs";

const and = (list) => (list.length > 1 ? `${list.slice(0, -1).join(", ")} and ${list.at(-1)}` : list[0]);
/** Text from the app, without surprises for the terminal. */
const plain = (s) => redact(s).replace(/\p{Cc}/gu, "");
const inUrl = (url) => {
  const u = new URL(url);
  return u.pathname + u.search;
};

/** One watcher per account, so the login headers are fetched once instead of for every request. They read the app's scripts too. */
export async function watching(accounts, options, work) {
  if (accounts[0]) automation(accounts[0].program);
  const code = new AppCode(),
    started = await Promise.allSettled(accounts.map((a) => Watcher.start(a, { code, ...options })));
  try {
    const bad = started.find((s) => s.reason);
    if (bad) throw bad.reason;
    return await work(Object.fromEntries(accounts.map((a, i) => [a.ref, started[i].value])), code);
  } finally {
    for (const s of started) s.value?.stop();
  }
}

/** The requests that only read, each of them once: GET, and GraphQL queries. `kinds` = what the app's code says about stored ones. */
export function repeatable(requests, kinds) {
  const out = new Map();
  for (const { method, url, body } of requests)
    if (["GET", "POST"].includes(method) && reads(method, url, body, kinds))
      out.set(`${method} ${url} ${body ?? ""}`, { method, url, ...(body != null ? { body } : {}) });
  return [...out.values()];
}

const LONG_ID = /[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/gi;
/** How we show a request: the address, and for GraphQL what is asked. Only the start and the end of a long id: many start the same. */
export function title({ url, body }, most = 160) {
  const q = graphql(body);
  if (!q) return cut(plain(inUrl(url)), most);
  const u = new URL(url);
  for (const [k, v] of [...u.searchParams]) if (v === q.name) u.searchParams.delete(k); // some apps put the name there too
  return cut(plain(`${inUrl(u.href)}  ${q.name || "a query without a name"} ${JSON.stringify(q.variables ?? {})}`), most);
}
const cut = (s, most) => {
  const short = s.replace(LONG_ID, (id) => `${id.slice(0, 8)}…${id.slice(-4)}`);
  return short.length > most ? `${short.slice(0, most - 1)}…` : short;
};
/** What a GraphQL request asks for, in full. */
export const askedWith = ({ body }) => {
  const q = graphql(body);
  return q?.variables && Object.keys(q.variables).length ? plain(JSON.stringify(q.variables)).slice(0, 4000) : undefined;
};

/** Stops when it is not certain that everyone is logged in: "refused" would prove nothing then. */
export async function proveLogins({ program, accounts, flags, watchers, code, print }, requests = []) {
  if (accounts.length < 2) fail("Pick at least two: an owner and someone to compare with");
  const auth = !!flags.auth,
    session = flags.session && target(program, flags.session.replace(/^GET /i, "")),
    logins = await checkLogins(accounts, { urls: requests, watchers, auth, session, kinds: code?.kinds });
  if (logins.missing.length) {
    const who = and(logins.missing.map((a) => a.label)),
      headers = !auth && accounts.some((a) => watchers[a.ref].requests.some((r) => r.auth.length));
    fail(
      `Nothing was compared: no request showed that ${who} ${logins.missing.length > 1 ? "are" : "is"} logged in, so "refused" would prove nothing.\n` +
        (headers ? "- The app sends login headers of its own. Add --auth to use them.\n" : "") +
        logins.missing.map((a) => `- Log in with: hb login ${a.ref}\n`).join("") +
        "- Already logged in? Keep a tab of the app open there, or name an address that needs a login: --session /api/me",
    );
  }
  print(`${and(accounts.map((a) => a.label))} are logged in`);
  return logins;
}

/** The command that repeats this. A GraphQL request is too long to type, so that goes in a file. */
export function again({ program, accounts, flags }, { method, url, body }) {
  const more = ["anon", "auth"].filter((f) => flags[f]).map((f) => ` --${f}`),
    command = `hb diff ${program.name} ${accounts.map((a) => a.label).join(" ")} ${method} "${plain(url)}"`;
  if (body == null) return command + more.join("");
  const dir = path.join(HOME, "requests", program.name),
    name = (graphql(body)?.name || "query").replace(/[^\w-]/g, "").slice(0, 40),
    file = path.join(dir, `${name}-${createHash("sha256").update(`${url} ${body}`).digest("hex").slice(0, 8)}.json`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeSafely(file, body);
  if (graphql(body)?.hidden) more.push(" --reads"); // hb diff does not see the app's code
  return `${command} --data "@${file}"${more.join("")}`;
}

/**
 * Repeats what only reads out of `seen` as everyone, one by one, and prints who gets what. Everything is kept in a run (see runs.mjs),
 * which is also what you get back. `lost` = who is not logged in any more.
 */
export async function replay(ctx, seen, logins, usual) {
  const { accounts, flags, watchers, print } = ctx,
    kinds = ctx.code?.kinds,
    list = repeatable(seen, kinds),
    max = Number(flags.max) || usual,
    { now, later } = choose(list, max),
    known = new Known(),
    run = ctx.run || newRun(ctx.program.name, ctx.kind || "compare", accounts, flags);
  run.total = now.length;
  print(`${list.length} different requests${list.length > max ? `, testing ${max} of them` : ""}\n`);

  try {
    await repeat();
    run.state = "done";
  } catch (e) {
    Object.assign(run, { state: "failed", error: e.message });
    throw e;
  } finally {
    saveRun(run);
    ctx.progress?.(run);
  }
  return run;

  async function repeat() {
    const count = { "!": 0, "?": 0, "=": 0, "~": 0, " ": 0 };
    let saved = Date.now();
    for (const r of now) {
      if (ctx.signal?.aborted) fail(`Stopped after ${run.results.length} of ${run.total} requests.`);
      const { url, ...rest } = r,
        out = known.explain(
          r,
          await compare(accounts, url, { ...rest, kinds, anon: !!flags.anon, auth: !!flags.auth, watchers }),
          watchers,
        );
      if (Object.values(watchers).some((w) => w.cdp.closed))
        fail(`The agent was paused or Brave was closed after ${run.results.length} of ${run.total} requests.`);
      const x = addResult(
        run,
        { method: r.method, title: title(r), again: again(ctx, r), asked: askedWith(r), kind: kindOf(r) },
        out,
      );
      count[x.sign]++;
      ctx.progress?.(run);
      if (Date.now() - saved > 5000) {
        saveRun(run); // so that others can follow it
        saved = Date.now();
      }
      print(`${x.sign} ${x.title}\n    ${x.others.map((o) => `${o.who}: ${o.text}`).join("\n    ")}`);
      if (r.body != null && "!?".includes(x.sign)) print(`    ${x.again}`);
    }
    print(`\n! ${count["!"]} with data of ${accounts[0].label}. First check whether that data is simply meant for everyone.`);
    print(`? ${count["?"]} with a part of it, or something that looks like it. Compare those by hand with: hb diff`);
    if (count["~"])
      print(
        `~ ${count["~"]} that they are probably meant to get: they belong to it, and it says little or their own app asks it too.`,
      );
    if (flags.anon)
      print(`= ${count["="]} that you also get without a login: meant for everyone, or open to everyone by mistake.`);
    else print("Add --anon to see which of these you also get without a login.");
    if (list.length > max)
      run.notes.push(
        `Not tested: ${later.length} more requests. Use a max of ${list.length} for all of them. The first ones: ${later
          .slice(0, 8)
          .map((r) => title(r, 80))
          .join(" | ")}`,
      );
    run.notes.push(...skipped(seen, kinds));

    const lost = await logins.again();
    run.lost = lost.map((a) => a.label);
    if (lost.length)
      run.notes.push(
        `NOT RELIABLE: ${and(run.lost)} lost the login during this run, so "refused" proves nothing. Log in again and repeat it.`,
      );
    print("");
    run.notes.forEach((l) => print(l));
    print(`\nKept as run ${run.id}. Look at one result with: hb results ${run.id} <number>`);
  }
}

/** The requests that are not repeated, because they may change something. As lines of text. */
export function skipped(requests, kinds, most = 10) {
  const groups = new Map();
  let total = 0,
    hidden = false;
  for (const r of requests) {
    if (repeatable([r], kinds).length) continue;
    const k = `${r.method} ${plain(new URL(r.url).pathname)}`.slice(0, 90);
    if (!groups.has(k)) groups.set(k, { n: 0, ops: new Set() });
    const g = groups.get(k);
    g.n++;
    total++;
    if (r.op) g.ops.add(r.op.replace(/[^\w.+-]/g, "")); // comes from the app too
    hidden ||= !!graphql(r.body, kinds)?.hidden;
  }
  if (!total) return [];
  const lines = [
    `Not tested: ${total} other request${total > 1 ? "s" : ""}, because they may change something. Check these by hand:`,
  ];
  for (const [k, g] of [...groups].slice(0, most)) {
    const ops = [...g.ops];
    lines.push(
      `  ${k}${g.n > 1 ? `  ${g.n}x` : ""}${ops.length ? `  (${ops.slice(0, 8).join(", ")}${ops.length > 8 ? `, and ${ops.length - 8} more` : ""})` : ""}`,
    );
  }
  if (groups.size > most) lines.push(`  and ${groups.size - most} more addresses`);
  if (hidden)
    lines.push("  Of some GraphQL requests (stored queries) neither the request nor the app's code says whether they only read.");
  return lines;
}
