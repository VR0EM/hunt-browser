// The same request as different accounts, each from its own tab. Cookies and tokens stay in Brave or in the memory of this
// process; they are never shown or stored.
import { createHash } from "node:crypto";
import { graphql, reads } from "./graphql.mjs";
import { fail, log, outOfScope, redact } from "./store.mjs";
import { judgeAll } from "./verdict.mjs";
import { appAuth } from "./watcher.mjs";
import { lan, openWorker, pace, settle, worker } from "./worker.mjs";

const MAX = 1_000_000; // characters of a response that we compare
/** Makes a full URL and checks the scope. */
export function target(prog, input) {
  let u;
  try {
    u = new URL(input, prog.url || undefined);
  } catch {
    fail(`"${input}" is not a full URL${prog.url ? "" : ` and ${prog.name} has no base URL`}`);
  }
  u.hash = "";
  const why = outOfScope(prog, u.href);
  if (why) fail(`Not sent: ${why}`);
  return u.href;
}

/** One request from this account's browser (or without login: anon). */
export async function send(
  acct,
  url,
  { method = "GET", body, headers = {}, auth = false, anon = false, write = false, watcher, kinds } = {},
) {
  method = method.toUpperCase();
  const prog = acct.program;
  url = target(prog, url);
  if (!/^[A-Z]{3,10}$/.test(method)) fail(`Unknown method ${method}`);
  if (!write && !reads(method, url, body, kinds))
    fail(`This ${method} can change data. Add --write if you want that on your own test data.`);
  const op = graphql(body)?.name;
  if (graphql(body) && !Object.keys(headers).some((k) => /^content-type$/i.test(k)))
    headers = { ...headers, "Content-Type": "application/json" };
  const extra = auth && !anon ? await appAuth(acct, url, watcher) : {},
    who = anon ? "anonymous" : acct.label;
  const w = anon ? await openWorker(acct, true) : await worker(acct);
  const { c, s } = w;
  const { origin } = new URL(url);
  // A worker tab handles one request at a time.
  const before = w.busy;
  let free;
  w.busy = new Promise((r) => (free = r));
  await before;
  try {
    w.real = lan.has(origin);
    await settle(w, origin, who);
    w.lan = false;
    w.blocked.clear(); // from here on only this request counts
    const init = {
      method,
      credentials: "include",
      cache: "no-store",
      referrer: new URL("/", url).href,
      headers: { ...prog.rules?.headers, ...extra, ...headers },
      ...(body != null ? { body } : {}),
    };
    await pace(prog);
    const at = Date.now();
    const expr = `(async()=>{try{const r=await fetch(${JSON.stringify(url)},${JSON.stringify(init)});const t=await r.text();return{status:r.status,url:r.url,redirected:r.redirected,type:(r.headers.get("content-type")||"").split(";")[0],length:t.length,body:t.slice(0,${MAX})}}catch(e){return{error:String(e.message||e)}}})()`;
    const go = async () =>
      (await c.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, s, 30000)).result.value;
    let v = await go();
    if (v.error && w.lan) {
      // A server on the local network (a lab): Brave only allows that from a page that came from that server itself.
      // So the first request never left. Load a real (non-existing) page, without scripts, and try again.
      w.lan = false;
      lan.add(origin);
      w.real = true;
      w.page = null;
      await settle(w, origin, who);
      v = await go();
    }
    const res = {
      who,
      ref: acct.ref,
      anon,
      method,
      asked: url,
      ...(op ? { op } : {}),
      at,
      ms: Date.now() - at,
      auth: Object.keys(extra),
      ...v,
    };
    if (v.error) res.error = redact(v.error);
    if (v.error && w.blocked.size) {
      res.blocked = true;
      res.error = `redirected to ${[...w.blocked].join(", ")}, outside the scope: blocked`;
    }
    if (v.body != null) res.hash = createHash("sha256").update(v.body).digest("hex").slice(0, 12);
    log({
      who: anon ? `${prog.name}/anonymous` : acct.ref,
      method,
      url: redact(url),
      ...(op ? { op: op.slice(0, 60) } : {}),
      status: v.status || 0,
      length: v.length ?? null,
      hash: res.hash || null,
      ...(res.error ? { error: res.error } : {}),
    });
    return res;
  } finally {
    free();
    if (anon) await w.close();
  }
}

/** First account = owner. The others (and anonymous) send the same request, one by one. */
export async function compare(accts, url, { anon = false, watchers = {}, ...opt } = {}) {
  if (accts.length + (anon ? 1 : 0) < 2) fail("Pick at least two: an owner and someone to compare with");
  if (new Set(accts.map((a) => a.ref)).size !== accts.length) fail("Each account can take part only once");
  if (accts.some((a) => a.program.name !== accts[0].program.name)) fail("Only compare accounts of the same program");
  if (opt.write || !reads((opt.method || "GET").toUpperCase(), target(accts[0].program, url), opt.body, opt.kinds))
    fail("Comparing only works with what only reads: GET, HEAD, OPTIONS, or POST with a GraphQL query. To write, use: hb as");
  const out = [];
  for (const a of accts)
    out.push(
      await send(a, url, { ...opt, watcher: watchers[a.ref] }).catch((e) => ({ who: a.label, ref: a.ref, error: e.message })),
    );
  if (anon)
    out.push(
      await send(accts[0], url, { ...opt, anon: true }).catch((e) => ({ who: "anonymous", anon: true, error: e.message })),
    );
  const verdicts = judgeAll(out);
  return out.map((r, i) => (i ? { ...r, verdict: verdicts[i - 1] } : r));
}
