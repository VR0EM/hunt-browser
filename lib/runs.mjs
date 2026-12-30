// Keeps what sweep, record and compare found, so that you (or an agent) can look at one result later without asking the app again.
import fs from "node:fs";
import path from "node:path";
import { exists } from "./client.mjs";
import { HOME, fail, redact, slug, writeSafely } from "./store.mjs";
import { json, sameValues, sign } from "./verdict.mjs";

const LONGEST = 50_000; // characters of an answer that we keep
const dirOf = (program) => path.join(HOME, "runs", slug(program, "Program"));
const fileOf = (program, n) => path.join(dirOf(program), `${n}.json`);
/** Text from the app, without tokens and without surprises for the terminal. Line ends stay. */
const clean = (s) => redact(s).replace(/[^\P{Cc}\n\t]/gu, "");

/** A new run with its own number. `kind` = sweep, record or compare. */
export function newRun(program, kind, accounts, flags = {}) {
  fs.mkdirSync(dirOf(program), { recursive: true, mode: 0o700 });
  let n = Math.max(0, ...numbers(program));
  for (;;)
    try {
      fs.closeSync(fs.openSync(fileOf(program, ++n), "wx", 0o600)); // also right when two commands start at once
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  const run = {
    id: `${program}/${n}`,
    program,
    n,
    kind,
    accounts: accounts.map((a) => a.label),
    anon: !!flags.anon,
    started: new Date().toISOString(),
    state: "running",
    pid: process.pid,
    total: 0,
    results: [],
    notes: [],
  };
  saveRun(run);
  return run;
}
export const saveRun = (run) => writeSafely(fileOf(run.program, run.n), JSON.stringify(run));
const read = (program, n) => {
  const run = JSON.parse(fs.readFileSync(fileOf(program, n), "utf8"));
  if (["running", "recording"].includes(run.state) && !exists(run.pid))
    Object.assign(run, { state: "failed", error: "hb was ended" });
  return run;
};

const numbers = (program) => {
  try {
    return fs.readdirSync(dirOf(program)).flatMap((f) => (/^\d+\.json$/.test(f) ? [parseInt(f)] : []));
  } catch {
    return [];
  }
};
export function loadRun(program, n) {
  if (!/^\d+$/.test(n)) fail(`A run is a number, for example ${program}/3`);
  try {
    return read(program, n);
  } catch {
    fail(`There is no run ${program}/${n}. See: hb results ${program}`);
  }
}
/** The latest runs of a program, newest first. */
export const listRuns = (program, most = 10) =>
  numbers(program)
    .sort((a, b) => b - a)
    .slice(0, most)
    .map((n) => {
      try {
        return read(program, n);
      } catch {
        return null; // just being made
      }
    })
    .filter(Boolean);

/** Adds one compared request. The answers themselves are only kept when there is something to look at. */
export function addResult(run, { method, title, again, asked, kind }, [owner, ...others]) {
  const signs = others.map((x) => sign(x.verdict)),
    worst = ["!", "?", "=", "~"].find((s) => signs.includes(s)) || " ",
    keep = worst !== " ";
  const answer = (x) => ({
    who: x.who,
    status: x.status || 0,
    length: x.length ?? null,
    ...(x.error ? { error: x.error } : {}),
    ...(keep && x.body != null
      ? { body: clean(x.body.slice(0, LONGEST)), ...(x.body.length > LONGEST ? { cut: true } : {}) }
      : {}),
  });
  const r = {
    n: run.results.length + 1,
    sign: worst,
    method,
    title,
    ...(kind ? { kind } : {}),
    ...(asked ? { asked } : {}),
    ...(keep ? { again } : {}),
    owner: answer(owner),
    others: others.map((x, i) => ({
      ...answer(x),
      sign: signs[i],
      text: x.verdict.text,
      ...(keep && !x.error ? { same: sameValues(owner, x).map(([k, v]) => [k, clean(String(v)).slice(0, 120)]) } : {}),
    })),
  };
  run.results.push(r);
  return r;
}

const NAMES = {
  "!": "with the owner's data",
  "?": "to compare by hand",
  "=": "also without a login",
  "~": "probably meant for them",
  " ": "without a sign of a leak",
};
/** Results of the same kind with the same outcome, as one. */
function together(results) {
  const out = new Map();
  for (const r of results) {
    const k = r.kind ? JSON.stringify([r.sign, r.kind, r.others.map((o) => o.text)]) : r.n;
    if (out.has(k)) out.get(k).like.push(r.n);
    else out.set(k, { ...r, like: [] });
  }
  return [...out.values()];
}
const like = (r) => (r.like.length ? ` (also ${r.like.join(", ")})` : "");
/** A run in a few lines: the numbers, and every result that deserves a look. */
export function summary(run, most = 25) {
  const of = (s) => run.results.filter((r) => r.sign === s),
    look = ["!", "?", "="].flatMap((s) => together(of(s))),
    normal = together(of("~")),
    state = {
      recording: "recording",
      running: `still going, ${run.results.length} of ${run.total} compared`,
      done: "done",
      failed: `stopped: ${run.error}`,
    };
  return [
    `Run ${run.id}: ${run.kind}, owner ${run.accounts[0]}, compared with ${[...run.accounts.slice(1), ...(run.anon ? ["a visitor without a login"] : [])].join(" and ")}. ${run.started.slice(0, 16).replace("T", " ")} UTC, ${state[run.state]}.`,
    ...(run.results.length
      ? [
          Object.entries(NAMES)
            .map(([s, t]) => `${of(s).length} ${t}`)
            .join(", "),
        ]
      : []),
    ...look
      .slice(0, most)
      .map(
        (r) =>
          `${r.sign} ${r.n}. ${r.method} ${r.title}${like(r)}\n     ${r.others.map((o) => `${o.who}: ${o.text}`).join("; ")}`,
      ),
    ...(look.length > most ? [`and ${look.length - most} more`] : []),
    ...(normal.length && most
      ? [
          "~ Probably meant for them. Only look at these when one of the names surprises you:",
          ...normal.map((r) => `  ${r.n}. ${r.title}${like(r)}`),
        ]
      : []),
    ...run.notes,
  ].join("\n");
}

/** For whoever follows along: how far it is, and what came out so far. */
export const progress = (run) => ({
  run: run.id,
  result: run.results.length ? counted(run) : "",
  ...(run.total ? { done: run.results.length, total: run.total } : {}),
});
function counted(run) {
  const of = (s) => run.results.filter((r) => r.sign === s).length,
    [a] = run.accounts,
    out = [
      [of("!"), `with data of ${a}`],
      [of("?"), "to compare by hand"],
      [of("="), "also without a login"],
      [of("~"), "probably meant for them"],
    ].filter(([n]) => n);
  const text = out.length ? out.map(([n, t]) => `${n} ${t}`).join(", ") : "No sign of a leak";
  return `${text} (${run.results.length} compared)${run.lost?.length ? `. Not reliable: ${run.lost.join(" and ")} lost the login` : ""}`;
}
/** What the sidebar shows of a run: what deserves a look, without the answers. */
export const findings = (run, most = 30) => ({
  id: run.id,
  list: ["!", "?", "="]
    .flatMap((s) => together(run.results.filter((r) => r.sign === s)))
    .slice(0, most)
    .map((r) => ({
      n: r.n,
      sign: r.sign,
      title: `${r.method} ${r.title}${like(r)}`,
      who: r.others.map((o) => `${o.who}: ${o.text}`),
    })),
  notes: run.notes,
  error: run.error,
});

const FEW = 2; // of a list that is shown in short
/** An answer in short: the first ones of a long list say enough, and so does the start of a long text. */
function brief(x) {
  if (typeof x === "string") return x.length > 200 ? `${x.slice(0, 160)}… (${x.length} characters)` : x;
  if (!x || typeof x !== "object") return x;
  if (!Array.isArray(x)) return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, brief(v)]));
  return x.length > FEW + 1 ? [...x.slice(0, FEW).map(brief), `… and ${x.length - FEW} more`] : x.map(brief);
}
const inShort = (body) => {
  const x = json(body);
  return x === undefined ? body : JSON.stringify(brief(x));
};

/**
 * One result: who got what, and which values were the same. `full` adds the answers themselves, with `short` without the rest of long
 * lists and texts.
 */
export function detail(run, n, { full = false, short = false, most = short ? 5000 : 20_000, how = "--full" } = {}) {
  const r = run.results[n - 1] || fail(`Run ${run.id} has ${run.results.length} results`);
  const got = (x) => x.error || `status ${x.status}, ${x.length} characters`,
    out = [`Result ${r.n} of run ${run.id}: ${r.method} ${r.title}`, `${r.owner.who} (owner): ${got(r.owner)}`];
  if (r.asked) out.splice(1, 0, `Asked with: ${r.asked}`);
  for (const o of r.others) {
    out.push(`${o.sign === " " ? "" : `${o.sign} `}${o.who}: ${o.text} (${got(o)})`);
    if (o.same?.length)
      out.push(
        `  The same values as ${r.owner.who}: ${o.same.map(([k, v]) => `${k || "value"} = ${JSON.stringify(v)}`).join(", ")}`,
      );
  }
  if (r.again) out.push(`Repeat it: ${r.again}`);
  if (r.sign === " ") out.push("The answers were not kept, because nothing in them looked like a leak.");
  else if (!full) out.push(`The answers themselves: add ${how}`);
  else
    for (const x of [r.owner, ...r.others]) {
      if (x.body == null) continue;
      if (short && x !== r.owner && x.body === r.owner.body) {
        out.push(`\n--- answer to ${x.who}: exactly what ${r.owner.who} got`);
        continue;
      }
      const body = short ? inShort(x.body) : x.body;
      out.push(`\n--- answer to ${x.who}${x.cut || body.length > most ? " (the first part)" : ""}`, body.slice(0, most));
    }
  return out.join("\n");
}
