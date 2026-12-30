// Experiments: a fixed order of steps by several accounts, with live streams, one clock and mandatory controls.
//
// The point is to answer "does C still get data after losing access?" without fooling yourself. A plan is refused when it
// lacks a positive control, and a run is called invalid (not "closed") when a control fails.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { sleep } from "./cdp.mjs";
import { clean, report } from "./report.mjs";
import { send } from "./request.mjs";
import * as S from "./store.mjs";
import { openStream, visit } from "./stream.mjs";
import { json, ok, refusal, shape } from "./verdict.mjs";
import { Watcher } from "./watcher.mjs";

const KINDS = ["request", "stream", "socket", "visit", "receives", "mustNotReceive", "wait"];
const OPENS = ["stream", "socket", "visit"];
const REQUEST = /^([A-Z]{3,10}) (\S+)$/;
const SAFE = /^(GET|HEAD|OPTIONS)$/;
const DENIED = [401, 403, 404];
const MAX_WAIT = 600;

const known = {
  top: ["title", "program", "object", "auth", "session", "steps", "cleanup"],
  step: ["as", ...KINDS, "watch", "expect", "contains", "lacks", "within", "json", "body", "headers", "say", "readOnly", "note"],
};
const unknownKey = (o, list, where) => {
  const bad = Object.keys(o).find((k) => !list.includes(k));
  if (bad) S.fail(`${where}: unknown field "${bad}". Use: ${list.join(", ")}`);
};
const kindOf = (s) => KINDS.find((k) => s[k] !== undefined);
/** Does this step possibly change data? */
export const writes = (s) =>
  !s.readOnly && ((!!s.request && !SAFE.test(s.request.split(" ")[0])) || (!!s.socket && !!s.say?.length));
/** Same request, regardless of who sends it. */
const requestKey = (s) => JSON.stringify([s.request, s.json ?? null, s.body ?? null, s.headers ?? null]);
/** An address without its parameters. */
const place = (url) => new URL(url).origin + new URL(url).pathname;
/** Does this step send the text? */
const sends = (s, text) => !!s.request && writes(s) && JSON.stringify([s.request, s.json, s.body]).includes(text);

function checkStep(s, where, program) {
  unknownKey(s, known.step, where);
  const kinds = KINDS.filter((k) => s[k] !== undefined);
  if (kinds.length !== 1) S.fail(`${where}: give exactly one of ${KINDS.join(", ")}`);
  const kind = kinds[0];
  if (kind === "wait") {
    if (!(s.wait > 0 && s.wait <= MAX_WAIT)) S.fail(`${where}: wait must be 1 to ${MAX_WAIT} seconds`);
    return;
  }
  S.account(`${program}/${s.as}`);
  if (s.within !== undefined && !(s.within > 0 && s.within <= MAX_WAIT))
    S.fail(`${where}: within must be 1 to ${MAX_WAIT} seconds`);
  if (kind === "request") {
    if (!REQUEST.test(s.request)) S.fail(`${where}: write a request as "GET /path"`);
    if (s.json !== undefined && s.body !== undefined) S.fail(`${where}: give json or body, not both`);
    const e = s.expect ?? "ok";
    if (!["ok", "denied"].includes(e) && !Number.isInteger(e))
      S.fail(`${where}: expect must be "ok", "denied" or a status number`);
    if (e === "denied" && writes(s)) S.fail(`${where}: expect "denied" needs a request that only reads (or readOnly: true)`);
    if (s.within && writes(s)) S.fail(`${where}: within repeats a request, so it only works for requests that read`);
  } else if (typeof s[kind] !== "string" || !s[kind]) S.fail(`${where}: ${kind} needs text`);
  if (kind === "visit" && !s.watch) S.fail(`${where}: visit needs watch, a part of the stream's address`);
  if (kind === "mustNotReceive" && s[kind].length < 5) S.fail(`${where}: use a longer, unique text (for example "{mark1}")`);
}

/** Refuses plans whose outcome could not prove anything. */
export function check(x) {
  if (!x || typeof x !== "object") S.fail("An experiment is an object with title, program, session and steps");
  unknownKey(x, known.top, "Experiment");
  if (!x.title) S.fail("Give the experiment a title: the question it answers");
  if (!Array.isArray(x.steps) || !x.steps.length) S.fail("The experiment has no steps");
  S.program(x.program);
  const session = typeof x.session === "string" ? { request: x.session } : x.session;
  if (!session?.request || !REQUEST.test(session.request))
    S.fail('Give a session check, for example session: "GET /api/me". It must answer differently without a login.');
  if (writes(session)) S.fail("The session check may only read");
  const steps = x.steps,
    cleanup = x.cleanup || [];
  steps.forEach((s, i) => checkStep(s, `Step ${i + 1}`, x.program));
  cleanup.forEach((s, i) => {
    checkStep(s, `Cleanup ${i + 1}`, x.program);
    if (!s.request) S.fail(`Cleanup ${i + 1}: only requests`);
    if (s.expect === "denied") S.fail(`Cleanup ${i + 1}: a cleanup has to work, so it cannot expect "denied"`);
  });

  steps.forEach((s, i) => {
    const before = steps.slice(0, i),
      kind = kindOf(s);
    if (s.expect === "denied" && !before.some((b) => b.request && requestKey(b) === requestKey(s) && (b.expect ?? "ok") === "ok"))
      S.fail(
        `Step ${i + 1}: first show that this request works for someone who may do it. Without that, a refusal proves nothing.`,
      );
    // An answer of 200 only counts as a refusal when we know which text is missing from it.
    if (
      s.expect === "denied" &&
      s.lacks &&
      !before.some((b) => b.request && requestKey(b) === requestKey(s) && (b.expect ?? "ok") === "ok" && b.contains === s.lacks)
    )
      S.fail(`Step ${i + 1}: first show that this request normally gives "${s.lacks}", with contains: "${s.lacks}"`);
    if (kind !== "receives" && kind !== "mustNotReceive") return;
    if (!before.some((b) => b.as === s.as && OPENS.includes(kindOf(b)))) S.fail(`Step ${i + 1}: ${s.as} has no open stream yet`);
    if (!before.some((b) => sends(b, s[kind]))) S.fail(`Step ${i + 1}: no earlier step sends "${s[kind]}"`);
    if (kind === "mustNotReceive" && before.some((b) => b.as === s.as && b.receives === s[kind]))
      S.fail(`Step ${i + 1}: ${s.as} already received "${s[kind]}" earlier. Send a new text, for example "{mark2}"`);
    if (kind === "mustNotReceive" && !before.some((b) => b.as === s.as && b.receives))
      S.fail(`Step ${i + 1}: first show that ${s.as}'s stream works, with a "receives" step before access is removed`);
  });
  const accounts = [...new Set([...steps, ...cleanup].map((s) => s.as).filter(Boolean))].map((l) =>
    S.account(`${x.program}/${l}`),
  );
  return { ...x, session, steps, cleanup, accounts };
}

const name = (label) => label.toUpperCase();
const and = (list) => (list.length > 1 ? `${list.slice(0, -1).join(", ")} and ${list.at(-1)}` : list[0]);
/** One step in plain words: [what, what should happen]. */
export function describe(s) {
  const kind = kindOf(s);
  if (kind === "wait") return [`wait ${s.wait} s`, ""];
  if (kind === "request") {
    const e = s.expect ?? "ok";
    const more = [s.contains && `contain "${s.contains}"`, s.lacks && `not contain "${s.lacks}"`]
      .filter(Boolean)
      .map((t) => ` and ${t}`)
      .join("");
    const want = e === "ok" ? "should work" : e === "denied" ? "should be denied" : `should give ${e}`;
    const body = s.json !== undefined ? JSON.stringify(s.json) : (s.body ?? "");
    return [
      s.request + (body ? ` ${body.length > 60 ? `${body.slice(0, 60)}...` : body}` : ""),
      want + more + (s.within ? ` within ${s.within} s` : ""),
    ];
  }
  if (kind === "stream") return [`opens stream ${s.stream}`, "keeps listening"];
  if (kind === "socket") return [`opens WebSocket ${s.socket}`, "keeps listening"];
  if (kind === "visit") return [`visits ${s.visit}`, `listens to "${s.watch}"`];
  if (kind === "receives") return ["listens", `should receive ${s.receives}`];
  return [`listens for ${s.within ?? 30} s`, `should NOT receive ${s.mustNotReceive}`];
}

/** Gives every {mark...} a value that is unique for this run, so old data can never look like a hit. */
export function fillMarks(x) {
  const values = {};
  const fill = (v) => {
    if (typeof v === "string")
      return v.replace(/\{(mark\d*)\}/g, (_, k) => (values[k] ??= `${k.toUpperCase()}-${randomBytes(4).toString("hex")}`));
    if (Array.isArray(v)) return v.map(fill);
    return v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, y]) => [k, fill(y)])) : v;
  };
  return { ...x, steps: fill(x.steps), cleanup: fill(x.cleanup) };
}

/** Is this response clearly from a logged-in user, given what an anonymous visitor gets? */
export function loggedIn(r, anon) {
  if (!ok(r)) return false;
  if (r.redirected && !anon.redirected) return false;
  if (anon.error && !anon.blocked) return false; // no answer is not the same as "not logged in"
  if (!ok(anon) || (anon.redirected && !r.redirected)) return true;
  const a = json(r.body),
    b = json(anon.body);
  if (refusal(a)) return false; // GraphQL says no with status 200
  return a !== undefined && b !== undefined ? JSON.stringify(shape(a)) !== JSON.stringify(shape(b)) : r.hash !== anon.hash;
}

/** Runs a checked experiment. onEvent gets every timeline entry as it happens. */
export async function run(checked, { onEvent = () => {}, signal } = {}) {
  const x = fillMarks(checked),
    account = Object.fromEntries(x.accounts.map((a) => [a.label, a]));
  const timeline = [],
    leads = [],
    problems = [],
    notes = [],
    listening = [],
    redirects = new Map(), // where a request ends up for someone who may do it
    watchers = {},
    started = Date.now();
  let wrote = false,
    denied = false,
    anon;
  const add = (e) => {
    const entry = { at: Date.now(), kind: "step", ...e };
    timeline.push(entry);
    onEvent(entry);
    return entry;
  };
  const stop = () => problems.length > 0 || signal?.aborted;

  const sendStep = (s, as) => {
    const [, method, url] = REQUEST.exec(s.request),
      a = account[as];
    const body = s.json !== undefined ? JSON.stringify(s.json) : s.body;
    const headers = { ...(s.json !== undefined ? { "Content-Type": "application/json" } : {}), ...s.headers };
    return send(a, url, { method, body, headers, auth: !!x.auth, watcher: watchers[as], write: true });
  };

  /** Everyone must be logged in, and the check must be able to tell the difference. */
  async function sessions(when) {
    if (!anon) {
      const [, method, url] = REQUEST.exec(x.session.request),
        body = x.session.json !== undefined ? JSON.stringify(x.session.json) : x.session.body;
      anon = await send(x.accounts[0], url, {
        method,
        body,
        headers: { ...(x.session.json !== undefined ? { "Content-Type": "application/json" } : {}), ...x.session.headers },
        anon: true,
        write: true,
      });
      if (anon.error && !anon.blocked) S.fail(`The session check got no answer without a login (${anon.error})`);
    }
    const out = [];
    for (const a of x.accounts) {
      const r = await sendStep(x.session, a.label);
      if (!loggedIn(r, anon)) out.push({ label: a.label, r });
    }
    const names = and(x.accounts.map((a) => name(a.label)));
    if (!out.length) add({ kind: "control", ok: true, action: `Session check ${when}`, result: `${names} logged in` });
    else {
      const same = ok(out[0].r) && ok(anon);
      add({
        kind: "control",
        ok: false,
        action: `Session check ${when}`,
        result: same
          ? `${and(out.map((o) => name(o.label)))}: same answer as without a login`
          : `${and(out.map((o) => name(o.label)))} not logged in (${out[0].r.error || out[0].r.status})`,
      });
    }
    return out.map((o) => o.label);
  }

  async function doRequest(s, n) {
    const want = s.expect ?? "ok",
      until = Date.now() + (s.within || 0) * 1000;
    for (;;) {
      if (writes(s)) wrote = true; // before sending: even a request that times out may have changed something
      const r = await sendStep(s, s.as);
      if (want === "ok" && ok(r) && r.redirected)
        redirects.set(requestKey(s), [...(redirects.get(requestKey(s)) || []), place(r.url)]);
      const sentAway = r.redirected && !redirects.get(requestKey(s))?.includes(place(r.url)); // to a login page, for example
      const isDenied = DENIED.includes(r.status) || (ok(r) && (sentAway || (!!s.lacks && !r.body?.includes(s.lacks))));
      const statusOk = want === "ok" ? ok(r) : want === "denied" ? isDenied : r.status === want;
      const missing = s.contains && !r.body?.includes(s.contains),
        extra = s.lacks && r.body?.includes(s.lacks);
      const good = !r.error && statusOk && !missing && !extra;
      if (!good && !r.error && Date.now() < until && !signal?.aborted) {
        await sleep(500);
        continue;
      }
      const result =
        (r.error || String(r.status)) +
        (r.redirected ? " (redirected)" : "") +
        (missing ? `, "${s.contains}" missing` : "") +
        (extra ? `, contains "${s.lacks}"` : "");
      add({ at: r.at, n, as: s.as, action: describe(s)[0], result, ok: good, write: writes(s), expect: want, step: s });
      if (good) {
        if (want === "denied") denied = true;
        return;
      }
      const stillIn = want === "denied" && ok(r) && !isDenied;
      if (!r.error && (stillIn || (extra && statusOk)))
        leads.push(
          stillIn
            ? `Step ${n}: ${name(s.as)} still gets ${r.status} on ${s.request}, which should be denied.`
            : `Step ${n}: ${name(s.as)} gets "${s.lacks}" from ${s.request}.`,
        );
      else problems.push(`Step ${n} did not do what it should: ${name(s.as)}, ${s.request}: ${result}.`);
      return;
    }
  }

  async function doOpen(s, n) {
    const kind = kindOf(s),
      stream = { as: s.as, text: "", seen: new Map(), ended: null };
    const onLive = () => (stream.ended = null); // the app opened a new one
    const onText = (t, at) => {
      stream.text = (stream.text + t).slice(-2_000_000);
      for (const w of wanted) if (!stream.seen.has(w) && stream.text.includes(w)) stream.seen.set(w, at);
    };
    const onEnd = (why, at) => {
      if (!stream.ended) {
        stream.ended = { why, at };
        add({ at, as: s.as, action: "Stream ended", result: why, ok: null });
      }
    };
    const opt = { onText, onLive, onEnd };
    if (writes(s)) wrote = true;
    const r =
      kind === "visit"
        ? await visit(account[s.as], s.visit, { ...opt, watch: s.watch })
        : await openStream(account[s.as], s[kind], {
            ...opt,
            socket: kind === "socket",
            say: s.say,
            write: true,
            headers: s.headers,
            auth: !!x.auth,
            watcher: watchers[s.as],
          });
    const good = !r.error && r.status < 400;
    add({
      at: r.at,
      n,
      as: s.as,
      action: describe(s)[0],
      result: r.error || (kind === "socket" ? "open" : String(r.status)),
      ok: good,
      write: writes(s),
      step: s,
    });
    if (good) {
      stream.close = r.close;
      listening.push(stream);
    } else problems.push(`Step ${n}: ${name(s.as)}'s stream did not open (${r.error || r.status}).`);
  }
  // Every text a stream must be searched for. Known up front, so an early arrival is never missed.
  const wanted = [...new Set(x.steps.map((s) => s.receives ?? s.mustNotReceive).filter(Boolean))];

  async function doListen(s, n) {
    const bad = s.mustNotReceive !== undefined,
      text = bad ? s.mustNotReceive : s.receives,
      ms = (s.within ?? (bad ? 30 : 10)) * 1000,
      from = Date.now();
    const mine = listening.filter((l) => l.as === s.as),
      hit = () =>
        mine
          .map((l) => l.seen.get(text))
          .filter(Boolean)
          .sort((a, b) => a - b)[0];
    while (!hit() && Date.now() - from < ms && !signal?.aborted) await sleep(50);
    if (signal?.aborted && !hit()) return;
    const at = hit(),
      sent = timeline.filter((e) => e.step && sends(e.step, text)).map((e) => e.at);
    if (at && at < Math.min(...sent)) {
      add({ at, n, as: s.as, action: `Receives ${text}`, result: "before anyone sent it", ok: false, step: s });
      problems.push(
        `Step ${n}: "${text}" was already on ${name(s.as)}'s stream before it was sent. Use a {mark}, which is unique.`,
      );
      return;
    }
    if (at)
      add({
        at,
        n,
        as: s.as,
        action: `Receives ${text}`,
        result: bad ? "data delivered" : "as expected",
        ok: !bad,
        received: true,
        step: s,
      });
    else
      add({
        n,
        as: s.as,
        action: `Listened for ${Math.round((Date.now() - from) / 1000)} s`,
        result: `${text} did not arrive`,
        ok: bad,
        step: s,
      });
    if (at && bad) {
      const last = timeline.filter((e) => e.expect === "denied" && e.ok && e.as === s.as).at(-1);
      leads.push(
        `Step ${n}: ${name(s.as)} still received new data${last ? `, ${((at - last.at) / 1000).toFixed(1)} s after a normal request was denied` : ""}.`,
      );
      if (!last)
        notes.push(
          `No step showed that ${name(s.as)} was denied by a normal request. Add one with expect: "denied" before the change.`,
        );
    }
    if (!at && !bad)
      problems.push(
        `Step ${n}: ${name(s.as)} should have received ${text} but did not. The stream does not show what we think, so the rest would prove nothing.`,
      );
    if (!at && bad) {
      const others = listening.some((l) => l.as !== s.as && l.seen.has(text));
      if (!others)
        notes.push(`Nobody else received ${text} on a stream either. Let the owner listen too, to prove the server sent it.`);
      const lost = mine.find((l) => l.ended && /browser lost/.test(l.ended.why));
      if (lost) problems.push("The connection to the browser was lost while listening.");
      // A stream that ended after the last proof that it works, but before anything changed, says nothing about access.
      const worked = timeline.filter((e) => e.as === s.as && e.received && e.ok).at(-1)?.at ?? 0,
        change = timeline.find((e) => e.write && e.at > worked)?.at ?? 0;
      if (mine.every((l) => l.ended && l.ended.at < change))
        problems.push(`${name(s.as)}'s stream had already ended before anything changed, so silence proves nothing.`);
    }
  }

  try {
    if (x.auth) for (const a of x.accounts) watchers[a.label] = await Watcher.start(a);
    const out = await sessions("before");
    if (out.length) problems.push(`${and(out.map(name))}: the session check does not show a login. Nothing was sent after that.`);
    for (const [i, s] of x.steps.entries()) {
      if (stop()) break;
      const kind = kindOf(s);
      if (kind === "wait") {
        const until = Date.now() + s.wait * 1000;
        while (Date.now() < until && !signal?.aborted) await sleep(100);
        add({ n: i + 1, action: describe(s)[0], result: "", ok: null, step: s });
      } else await (kind === "request" ? doRequest : OPENS.includes(kind) ? doOpen : doListen)(s, i + 1);
    }
    if (!out.length && !signal?.aborted) {
      const gone = await sessions("after");
      // Losing the session explains silence, but it does not explain away data that did arrive.
      if (gone.length && leads.length)
        notes.push(`${and(gone.map(name))} had no valid session at the end. Check whether the change itself caused that.`);
      else if (gone.length) problems.push(`${and(gone.map(name))} had no valid session at the end, so silence proves nothing.`);
    }
  } catch (e) {
    problems.push(e.message);
    add({ kind: "control", action: "Stopped", result: e.message, ok: false });
  }
  if (signal?.aborted) problems.push("Stopped by the user.");
  await Promise.all(listening.map((l) => l.close().catch(() => {})));

  if (wrote)
    for (const [i, s] of x.cleanup.entries()) {
      const r = await sendStep(s, s.as).catch((e) => ({ error: e.message })),
        good = !r.error && ((s.expect ?? "ok") === "ok" ? ok(r) : r.status === s.expect);
      add({
        kind: "cleanup",
        at: r.at ?? Date.now(),
        as: s.as,
        action: s.request,
        result: r.error || String(r.status),
        ok: good,
        step: s,
      });
      if (!good) notes.push(`Cleanup ${i + 1} failed (${s.request}). Restore this by hand.`);
    }
  for (const w of Object.values(watchers)) w.stop();

  // A failed control before the first lead makes everything after it meaningless; a problem after a lead does not undo it.
  const verdict = leads.length ? "lead" : problems.length ? "invalid" : "closed";
  if (leads.length) notes.push("Repeat it on a second object, and wait longer to rule out a short cache.");
  if (verdict === "closed" && !denied && x.steps.some((s) => s.mustNotReceive))
    notes.push("No normal request was shown to be denied, so it is unclear when access really ended.");
  timeline.sort((a, b) => a.at - b.at);
  return {
    title: x.title,
    program: x.program,
    object: x.object || "",
    session: x.session.request,
    accounts: x.accounts.map((a) => ({ label: a.label, role: a.role })),
    steps: x.steps,
    verdict,
    leads,
    problems,
    notes,
    started,
    ended: Date.now(),
    timeline,
  };
}

async function read(file) {
  if (!file) S.fail("Which file? For example: hb experiment examples/access-removed.mjs");
  const full = path.resolve(file);
  if (!fs.existsSync(full)) S.fail(`${full} does not exist`);
  try {
    return full.endsWith(".json") ? JSON.parse(fs.readFileSync(full, "utf8")) : (await import(pathToFileURL(full).href)).default;
  } catch (e) {
    S.fail(`Cannot read ${full}: ${e.message}`);
  }
}

/** hb experiment <file> [--go] [--out dir]. Returns the exit code: 0 lead or closed, 2 invalid. */
export async function command(file, { go, out, print: show, bold, dim, paint }) {
  const print = (text) => show(S.redact(text));
  const x = check(await read(file)),
    tag = (l) => (l ? paint(S.account(`${x.program}/${l}`).color, ` ${l} `) : "   ");
  if (!go) {
    print(`${bold(x.title)}\n${x.object ? `Object: ${x.object}\n` : ""}`);
    print(`       check  ${and(x.accounts.map((a) => name(a.label)))} logged in  ${dim(x.session.request)}`);
    const line = (n, s) => {
      const [what, want] = describe(s);
      print(
        ` ${writes(s) ? "*" : " "} ${String(n).padStart(2)}  ${tag(s.as)} ${what.padEnd(46)} ${dim(want)}${s.note ? dim(`  (${s.note})`) : ""}`,
      );
    };
    x.steps.forEach((s, i) => line(i + 1, s));
    print(`       check  ${and(x.accounts.map((a) => name(a.label)))} still logged in`);
    if (x.cleanup.length) {
      print("\nCleanup, also when something fails:");
      x.cleanup.forEach((s, i) => line(i + 1, s));
    }
    print(`\n* changes data. Nothing was sent. Run it with: hb experiment ${file} --go`);
    return 0;
  }
  S.automation(S.program(x.program));
  const stopper = new AbortController(),
    onInt = () => stopper.abort();
  // The first Ctrl-C (or a request to stop) still cleans up; a second one stops at once.
  process.once("SIGINT", onInt);
  process.once("SIGTERM", onInt);
  const onEvent = (e) =>
    print(
      `${dim(new Date(e.at).toISOString().slice(11, 23))}  ${tag(e.as)} ${S.redact(e.action).padEnd(46)} ${S.redact(e.result)}${e.ok === false && e.kind !== "cleanup" ? bold(e.step?.mustNotReceive || e.expect === "denied" ? "   SHOULD NOT HAPPEN" : "   FAILED") : ""}`,
    );
  print(`${bold(x.title)}\n`);
  const r = await run(x, { onEvent, signal: stopper.signal });
  process.off("SIGINT", onInt);
  process.off("SIGTERM", onInt);
  const dir = path.resolve(
    out ||
      path.join(S.HOME, "experiments", `${new Date(r.started).toISOString().slice(0, 19).replace(/[T:]/g, "-")}-${x.program}`),
  );
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, "report.md"), report(r), { mode: 0o600 });
  fs.writeFileSync(
    path.join(dir, "timeline.json"),
    clean(
      JSON.stringify(
        {
          ...r,
          steps: r.steps.map((s) => ({ ...s, headers: undefined })),
          timeline: r.timeline.map((e) => ({ ...e, step: undefined })),
        },
        null,
        1,
      ),
    ),
    { mode: 0o600 },
  );
  print(
    `\n${bold({ lead: "Lead", closed: "Closed", invalid: "Invalid" }[r.verdict])}: ${{ lead: r.leads.join(" "), closed: "everything went as it should.", invalid: `this proves nothing. ${r.problems.join(" ")}` }[r.verdict]}`,
  );
  if (r.verdict === "lead" && r.problems.length) print(`Also: ${r.problems.join(" ")}`);
  for (const n of r.notes) print(`- ${n}`);
  print(dim(`\nReport: ${path.join(dir, "report.md")}`));
  return r.verdict === "invalid" ? 2 : 0;
}
