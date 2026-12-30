// What happened, in words for the human: what the AI and hb did, and what the human did in the sidebar. Shown live in the sidebar and by hb log.
// (log.jsonl is something else: every single request we sent.)
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { exists } from "./client.mjs";
import { HOME, redact } from "./store.mjs";

const FILE = path.join(HOME, "activity.jsonl"),
  TAIL = 300_000; // bytes that we look back in the file
/** One line, without tokens. */
const clean = (s) =>
  redact(s)
    .replace(/[\p{Cc}\s]+/gu, " ")
    .trim()
    .slice(0, 240);

function add(entry) {
  for (const k of ["text", "result"]) if (entry[k] !== undefined) entry[k] = clean(entry[k]);
  try {
    fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
    fs.appendFileSync(FILE, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch (e) {
    console.error(`Could not note what happened: ${e.message}`); // the work itself goes on
  }
}
/**
 * Notes that something begins. `by` = AI, hb or you. Gives a function that adds to it later: { state: "done" | "failed", result, ... }.
 * `account` is a reference such as acme/a, or only the program.
 */
export function begin({ by, account, text, ...more }) {
  const id = randomBytes(6).toString("hex"),
    [program, who = ""] = String(account ?? "").split("/");
  add({ id, t: Date.now(), by, program: clean(program), who: clean(who), text, state: "busy", pid: process.pid, ...more });
  return (change) => add({ id, ...(change.state ? { end: Date.now() } : {}), ...change });
}
/** Notes something that is over at once. */
export const note = (entry) => begin(entry)({ state: "done" });
/** Notes what `f` does and how it ended. `f` gets the function that adds to it. */
export async function during(entry, f) {
  const change = begin(entry);
  let over = false;
  try {
    const out = await f((more) => {
      over ||= !!more.state; // it already said how it ended
      change(more);
    });
    if (!over) change({ state: "done" });
    return out;
  } catch (e) {
    change({ state: "failed", result: e.message });
    throw e;
  }
}

/** The latest things that happened, oldest first. */
export function recent({ program, most = 50 } = {}) {
  const all = new Map();
  for (const line of tail()) {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue; // the first line of the part we read, or one that is being written
    }
    if (all.has(e.id)) Object.assign(all.get(e.id), e);
    else if (e.t) all.set(e.id, e);
  }
  const out = [];
  for (const e of all.values()) {
    if (program && e.program !== program) continue;
    if (e.state === "busy" && !exists(e.pid)) Object.assign(e, { state: "failed", result: "Ended halfway" });
    const before = out.at(-1),
      same = before && !before.run && ["by", "program", "who", "text", "state", "result"].every((k) => before[k] === e[k]);
    if (same) Object.assign(before, { times: (before.times || 1) + 1, t: e.t, end: e.end });
    else out.push(e);
  }
  return out.slice(-most);
}
function tail() {
  let f;
  try {
    f = fs.openSync(FILE, "r");
  } catch {
    return [];
  }
  try {
    const { size } = fs.fstatSync(f),
      b = Buffer.alloc(Math.min(size, TAIL));
    fs.readSync(f, b, 0, b.length, size - b.length);
    return b.toString("utf8").split("\n").filter(Boolean);
  } finally {
    fs.closeSync(f);
  }
}

const q = (s) => `"${String(s ?? "").slice(0, 80)}"`;
/** role=tab[name="Users"] as we show it: tab "Users". */
const plainly = (target) => String(target).replace(/^role=(\w+)\[name=(".*")i?\]$/, "$1 $2");
/** A command for the page in words. `names` knows what the refs in the last snapshot were. */
export function describe(action, [x, y] = [], names = new Map()) {
  const on = (t) => names.get(t) || plainly(t);
  return (
    {
      goto: `Open ${x}`,
      "tab-new": x ? `Open ${x} in a new tab` : "Open a new tab",
      "tab-close": "Close a tab",
      "tab-list": "Look which tabs are open",
      "tab-select": `Go to tab ${x}`,
      snapshot: "Look at the page",
      screenshot: "Take a picture of the page",
      find: `Search the page for ${q(x)}`,
      click: `Click ${on(x)}`,
      dblclick: `Double-click ${on(x)}`,
      hover: `Point at ${on(x)}`,
      check: `Tick ${on(x)}`,
      uncheck: `Untick ${on(x)}`,
      fill: `Fill in ${q(y)} at ${on(x)}`,
      type: `Type ${q(x)}`,
      press: `Press ${x}`,
      select: `Choose ${q(y)} at ${on(x)}`,
      reload: "Reload the page",
      "go-back": "Go back",
      "go-forward": "Go forward",
    }[action] || `Playwright: ${action}`
  );
}
/** Reads from the lines of a page (see page.mjs) what each ref is: e12 -> button "Save". */
export function namesIn(lines, names = new Map()) {
  for (const line of lines) {
    const [, what, ref] = /^\s*(\w+(?: "(?:[^"\\]|\\.)*")?) \[(\w+)\]/.exec(line) || [];
    if (ref) names.set(ref, what);
  }
  return names;
}
