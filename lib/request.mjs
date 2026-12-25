// The same request as different accounts, each from its own tab. Cookies and tokens stay in Brave or in the memory of this
// process; they are never shown or stored.
import { createHash, randomBytes } from "node:crypto";
import { Cdp, sleep } from "./brave.mjs";
import { endpoint } from "./service.mjs";
import { fail, log, outOfScope, proxyFor, redact } from "./store.mjs";

/** Connection that only sees the tabs of this account. */
export const connect = async (acct) => Cdp.connect(await endpoint(acct.ref));

const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);
const AUTH = /^(authorization|x-[\w-]*(auth|token|csrf|xsrf|api-?key|session)[\w-]*|csrf-token|xsrf-token)$/i;
const MAX = 1_000_000; // characters of a response that we compare
const GAP = 250; // ms between two requests to the same program (max 4 per second)
const last = new Map();
async function pace(name) {
  const at = Math.max(Date.now(), (last.get(name) || 0) + GAP);
  last.set(name, at);
  if (at > Date.now()) await sleep(at - Date.now());
}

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

/** Follows the in-scope API requests (fetch/XHR) in all tabs of an account. */
export class Watcher {
  requests = [];
  auth = new Map();
  #sessions = new Map();
  #byId = new Map();
  static async start(acct) {
    const w = new Watcher();
    w.acct = acct;
    w.cdp = await connect(acct);
    w.cdp.on((e) => w.#event(e));
    await w.cdp.send("Target.setDiscoverTargets", { discover: true });
    const { targetInfos } = await w.cdp.send("Target.getTargets");
    await Promise.all(targetInfos.map((t) => w.#attach(t)));
    return w;
  }
  async #attach(t) {
    if (t.type !== "page" || this.#sessions.has(t.targetId) || t.url.includes("/.hb-")) return;
    this.#sessions.set(t.targetId, null);
    try {
      const { sessionId } = await this.cdp.send("Target.attachToTarget", { targetId: t.targetId, flatten: true });
      this.#sessions.set(t.targetId, sessionId);
      await this.cdp.send("Network.enable", {}, sessionId);
    } catch {
      this.#sessions.delete(t.targetId);
    }
  }
  #event({ method, params: p, sessionId }) {
    if (method === "Target.targetCreated") return void this.#attach(p.targetInfo);
    if (method === "Target.targetDestroyed") return void this.#sessions.delete(p.targetId);
    if (
      method === "Network.requestWillBeSent" &&
      ["XHR", "Fetch"].includes(p.type) &&
      !p.documentURL?.includes("/.hb-") &&
      !outOfScope(this.acct.program, p.request.url)
    ) {
      const names = Object.entries(p.request.headers).filter(([k]) => AUTH.test(k));
      if (names.length) this.auth.set(new URL(p.request.url).host, Object.fromEntries(names));
      const r = {
        id: `${sessionId}:${p.requestId}`,
        t: Date.now(),
        method: p.request.method,
        url: p.request.url,
        status: 0,
        type: "",
        op: operation(p.request),
        auth: names.map(([k]) => k),
      };
      this.#byId.set(r.id, r);
      this.requests.push(r);
      if (this.requests.length > 300) this.#byId.delete(this.requests.shift().id);
    }
    if (method === "Network.responseReceived") {
      const r = this.#byId.get(`${sessionId}:${p.requestId}`);
      if (r) {
        r.status = p.response.status;
        r.type = p.response.mimeType;
      }
    }
  }
  /** Reloads the in-scope tabs and waits until the app makes no new requests for 1 second (at most `ms`). */
  async reload(ms = 6000) {
    const { targetInfos } = await this.cdp.send("Target.getTargets");
    let n = 0;
    for (const t of targetInfos) {
      const s = this.#sessions.get(t.targetId);
      if (s && !outOfScope(this.acct.program, t.url)) {
        await this.cdp.send("Page.reload", {}, s);
        n++;
      }
    }
    const from = Date.now();
    while (n && Date.now() - from < ms) {
      await sleep(100);
      if (Date.now() - Math.max(from + 500, this.requests.at(-1)?.t || 0) > 1000) break;
    }
    return n;
  }
  stop() {
    this.cdp.close();
  }
}
function operation(req) {
  if (!req.postData || !/json/i.test(req.headers["Content-Type"] || req.headers["content-type"] || "")) return "";
  try {
    const b = JSON.parse(req.postData);
    return String((Array.isArray(b) ? b[0] : b)?.operationName || "").slice(0, 60);
  } catch {
    return "";
  }
}

/** Login headers (Authorization, CSRF, ...) that the app itself sends to this host. Only in memory. */
async function appAuth(acct, url, watcher) {
  const host = new URL(url).host;
  const w = watcher || (await Watcher.start(acct));
  try {
    if (!w.auth.has(host) && !w.tried?.has(host)) {
      (w.tried ??= new Set()).add(host);
      await w.reload();
    }
    return w.auth.get(host) || {};
  } finally {
    if (!watcher) w.stop();
  }
}

// One empty worker tab per account for all requests of a command, so tabs do not keep flashing by.
const workers = new Map(),
  lan = new Set(); // lan: servers on the local network
function worker(acct) {
  if (!workers.has(acct.ref))
    workers.set(
      acct.ref,
      openWorker(acct).catch((e) => {
        workers.delete(acct.ref);
        throw e;
      }),
    );
  return workers.get(acct.ref);
}
async function openWorker(acct, anon = false) {
  const prog = acct.program,
    c = await connect(acct);
  let ctx;
  if (anon) {
    const via = proxyFor(prog)?.address;
    ctx = (
      await c.send("Target.createBrowserContext", {
        disposeOnDetach: true,
        ...(via ? { proxyServer: `http://${via}`, proxyBypassList: "<-loopback>" } : {}),
      })
    ).browserContextId;
  }
  const { targetId } = await c.send(
    "Target.createTarget",
    { url: "about:blank", ...(ctx ? { browserContextId: ctx, hidden: true } : {}) },
    undefined,
    45000,
  );
  const { sessionId: s } = await c.send("Target.attachToTarget", { targetId, flatten: true });
  const w = { c, s, page: null, blocked: new Set() };
  c.on(({ method: m, params: p, sessionId }) => {
    if (sessionId !== s) return;
    if (m === "Network.loadingFailed" && /LocalNetwork/.test(p.corsErrorStatus?.corsError)) w.lan = true;
    if (m !== "Fetch.requestPaused") return;
    const u = p.request.url,
      id = { requestId: p.requestId };
    const done =
      u === w.page && w.real
        ? c.send("Fetch.continueRequest", id, s)
        : u === w.page
          ? c.send(
              "Fetch.fulfillRequest",
              { ...id, responseCode: 200, responseHeaders: [{ name: "Content-Type", value: "text/html" }], body: "" },
              s,
            )
          : outOfScope(prog, u)
            ? (w.blocked.add(new URL(u).host), c.send("Fetch.failRequest", { ...id, errorReason: "BlockedByClient" }, s))
            : c.send("Fetch.continueRequest", id, s);
    done.catch(() => {});
  });
  await c.send("Network.enable", {}, s);
  await c.send("Network.setBypassServiceWorker", { bypass: true }, s);
  await c.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, s);
  w.close = async () => {
    await c.send("Target.closeTarget", { targetId }).catch(() => {});
    if (ctx) await c.send("Target.disposeBrowserContext", { browserContextId: ctx }).catch(() => {});
    c.close();
  };
  return w;
}
/** Closes the worker tabs. Belongs at the end of every command. */
export async function done() {
  const all = [...workers.values()];
  workers.clear();
  await Promise.all(
    all.map((w) =>
      w.then(
        (x) => x.close(),
        () => {},
      ),
    ),
  );
}

/** Puts the worker on an empty page of the right origin. We fill in that page ourselves, so the server only sees the real request. */
async function settle(w, origin, who) {
  const { c, s } = w;
  if (w.page?.startsWith(`${origin}/`)) return;
  await c.send("Emulation.setScriptExecutionDisabled", { value: w.real }, s);
  await c.send("Page.setBypassCSP", { enabled: w.real }, s);
  w.page = `${origin}/.hb-${randomBytes(6).toString("hex")}`;
  const nav = await c.send("Page.navigate", { url: w.page }, s);
  if (nav.errorText) {
    w.page = null;
    fail(`${who}: ${nav.errorText}`);
  }
  for (let i = 0; i < 40; i++) {
    if (
      (await c.send("Runtime.evaluate", { expression: "location.href+document.readyState" }, s)).result.value ===
      w.page + "complete"
    )
      break;
    await sleep(50);
  }
  // The page's own scripts were skipped while loading; from here on ours need event handlers (WebSocket).
  if (w.real) await c.send("Emulation.setScriptExecutionDisabled", { value: false }, s);
}

/** One request from this account's browser (or without login: anon). */
export async function send(
  acct,
  url,
  { method = "GET", body, headers = {}, auth = false, anon = false, write = false, watcher } = {},
) {
  method = method.toUpperCase();
  const prog = acct.program;
  url = target(prog, url);
  if (!/^[A-Z]{3,10}$/.test(method)) fail(`Unknown method ${method}`);
  if (!SAFE.has(method) && !write) fail(`${method} can change data. Add --write if you want that on your own test data.`);
  const extra = auth && !anon ? await appAuth(acct, url, watcher) : {},
    who = anon ? "anonymous" : acct.label;
  const w = anon ? await openWorker(acct, true) : await worker(acct);
  const { c, s } = w;
  w.blocked.clear();
  const { origin } = new URL(url);
  try {
    w.real = lan.has(origin);
    await settle(w, origin, who);
    const init = {
      method,
      credentials: "include",
      cache: "no-store",
      referrer: new URL("/", url).href,
      headers: { ...extra, ...headers },
      ...(body != null ? { body } : {}),
    };
    await pace(prog.name);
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
    const res = { who, ref: acct.ref, anon, method, asked: url, at, ms: Date.now() - at, auth: Object.keys(extra), ...v };
    if (v.error && w.blocked.size) res.error = `redirected to ${[...w.blocked].join(", ")}, outside the scope: blocked`;
    if (v.body != null) res.hash = createHash("sha256").update(v.body).digest("hex").slice(0, 12);
    log({
      who: anon ? `${prog.name}/anonymous` : acct.ref,
      method,
      url: redact(url),
      status: v.status || 0,
      length: v.length ?? null,
      hash: res.hash || null,
      ...(res.error ? { error: res.error } : {}),
    });
    return res;
  } finally {
    if (anon) await w.close();
  }
}

export const shape = (x, d = 0) =>
  d > 8
    ? "…"
    : Array.isArray(x)
      ? x.length
        ? [shape(x[0], d + 1)]
        : []
      : x && typeof x === "object"
        ? Object.fromEntries(
            Object.keys(x)
              .sort()
              .map((k) => [k, shape(x[k], d + 1)]),
          )
        : x === null
          ? "null"
          : typeof x;
export const json = (b) => {
  try {
    return JSON.parse(b);
  } catch {
    return undefined;
  }
};
export const ok = (r) => !r.error && r.status >= 200 && r.status < 300;

/** Verdict on someone else's response, compared with the owner's. `leak` = worth a look. */
export function judge(owner, r) {
  if (r.error) return { code: "error", leak: false, text: r.error };
  if (!ok(owner))
    return {
      code: "no-baseline",
      leak: false,
      text: `${owner.who} gets no answer either (${owner.error || owner.status}), so this proves nothing`,
    };
  if (!ok(r)) return { code: "refused", leak: false, text: `refused (${r.status})` };
  if (r.redirected && !owner.redirected)
    return { code: "redirected", leak: false, text: `redirected to ${new URL(r.url).pathname}` };
  const same = r.hash === owner.hash && r.length === owner.length;
  const html = /html/.test(owner.type);
  if (same && html) return { code: "same-page", leak: false, text: "same HTML; often just the empty app" };
  if (same && !owner.length) return { code: "empty", leak: false, text: "both responses are empty" };
  if (same) return { code: "same", leak: true, text: `gets exactly the same as ${owner.who}` };
  const a = json(owner.body),
    b = json(r.body);
  if (a !== undefined && b !== undefined && JSON.stringify(shape(a)) === JSON.stringify(shape(b)))
    return { code: "same-shape", leak: false, text: "same kind of response with other content; often their own data" };
  return { code: "different", leak: false, text: `different response (${r.status})` };
}

/** Turns a ws(s) address into http(s), so the same scope check applies. */
const asHttp = (url) => url.replace(/^ws(s?):/i, "http$1:");

/**
 * Opens a stream as this account and keeps reading it: a streaming fetch (also server-sent events) or a WebSocket.
 * onText gets every piece of text with its arrival time; onEnd is called once when the stream stops.
 */
export async function openStream(
  acct,
  input,
  { socket = false, method = "GET", body, headers = {}, auth = false, say = [], watcher, onText, onEnd } = {},
) {
  const url = target(acct.program, asHttp(input)),
    { origin } = new URL(url);
  const extra = auth && !socket ? await appAuth(acct, url, watcher) : {};
  const w = await openWorker(acct),
    { c, s } = w,
    name = `hb${randomBytes(6).toString("hex")}`;
  let ended = false;
  const end = (why) => {
    if (!ended) {
      ended = true;
      onEnd?.(why, Date.now());
    }
  };
  c.on(({ method: m, params: p, sessionId }) => {
    if (sessionId !== s || m !== "Runtime.bindingCalled" || p.name !== name) return;
    const d = JSON.parse(p.payload);
    if (d.end) end(d.end);
    else onText?.(d.text, Date.now());
  });
  c.onclose(() => end("connection to the browser lost"));
  const close = async () => {
    ended = true;
    await w.close();
  };
  try {
    await c.send("Runtime.enable", {}, s);
    await c.send("Runtime.addBinding", { name }, s);
    const init = {
      method,
      credentials: "include",
      cache: "no-store",
      headers: { Accept: "text/event-stream, */*", ...extra, ...headers },
      ...(body != null ? { body } : {}),
    };
    const emit = `const emit=(o)=>globalThis[${JSON.stringify(name)}](JSON.stringify(o));`;
    const script = socket
      ? `new Promise((done)=>{${emit}const w=new WebSocket(${JSON.stringify(url.replace(/^http/, "ws"))});w.binaryType="arraybuffer";w.onopen=()=>{for(const x of ${JSON.stringify(say)})w.send(x);done({status:101})};w.onerror=()=>done({error:"the WebSocket did not open"});setTimeout(()=>{if(w.readyState===0){w.onclose=w.onerror=null;w.close();done({error:"the WebSocket did not open within 5 seconds",hangs:true})}},5000);w.onmessage=(e)=>emit({text:typeof e.data==="string"?e.data:new TextDecoder().decode(e.data)});w.onclose=(e)=>emit({end:"closed ("+e.code+")"});globalThis.hbKeep=w})`
      : `(async()=>{${emit}try{const r=await fetch(${JSON.stringify(url)},${JSON.stringify(init)});if(r.ok&&r.body)(async()=>{const d=r.body.getReader(),t=new TextDecoder();for(;;){const{done,value}=await d.read();if(done)break;emit({text:t.decode(value,{stream:true})})}emit({end:"closed by the server"})})().catch((e)=>emit({end:String(e.message||e)}));return{status:r.status}}catch(e){return{error:String(e.message||e)}}})()`;
    const go = async () => {
      w.real = lan.has(origin);
      await settle(w, origin, acct.label);
      return (await c.send("Runtime.evaluate", { expression: script, awaitPromise: true, returnByValue: true }, s, 30000)).result
        .value;
    };
    await pace(acct.program.name);
    const at = Date.now();
    let v = await go();
    // Same local network rule as in send(). For a WebSocket Brave does not refuse, it waits for a permission nobody will give.
    if (v.error && (w.lan || (v.hangs && !lan.has(origin)))) {
      w.lan = false;
      lan.add(origin);
      w.page = null;
      v = await go();
    }
    if (v.error && w.blocked.size) v.error = `redirected to ${[...w.blocked].join(", ")}, outside the scope: blocked`;
    log({
      who: acct.ref,
      method: socket ? "SOCKET" : `${method} stream`,
      url: redact(url),
      status: v.status || 0,
      ...(v.error ? { error: v.error } : {}),
    });
    if (v.error || v.status >= 400) await close();
    return { at, ...v, close };
  } catch (e) {
    await close();
    throw e;
  }
}

/**
 * Opens a page of the app as this account and listens to the streams the app itself opens (WebSocket, EventSource, fetch)
 * whose address contains `watch`. Streams inside iframes and workers are not seen.
 */
export async function visit(acct, input, { watch, onText, onEnd, ms = 15000 } = {}) {
  const url = target(acct.program, input),
    c = await connect(acct),
    streams = new Map();
  const { targetId } = await c.send("Target.createTarget", { url: "about:blank" }, undefined, 45000);
  let closing = false;
  const close = async () => {
    closing = true;
    await c.send("Target.closeTarget", { targetId }).catch(() => {});
    c.close();
  };
  try {
    const { sessionId: s } = await c.send("Target.attachToTarget", { targetId, flatten: true });
    const wanted = (u) => u.includes(watch) && !outOfScope(acct.program, asHttp(u));
    const text = (id, b64) => {
      const x = streams.get(id);
      if (x && b64) onText?.(x.decode(b64), Date.now());
    };
    const open = (id, u) => {
      const t = new TextDecoder();
      streams.set(id, { url: u, live: false, decode: (b) => t.decode(Buffer.from(b, "base64"), { stream: true }) });
    };
    c.on(({ method: m, params: p, sessionId }) => {
      if (sessionId !== s) return;
      if (m === "Network.webSocketCreated" && wanted(p.url)) {
        open(p.requestId, p.url);
        streams.get(p.requestId).live = true;
      }
      if (m === "Network.requestWillBeSent" && ["XHR", "Fetch", "EventSource"].includes(p.type) && wanted(p.request.url))
        open(p.requestId, p.request.url);
      const x = streams.get(p.requestId);
      if (!x) return;
      if (m === "Network.responseReceived") {
        x.live = p.response.status < 400;
        if (p.type !== "EventSource")
          c.send("Network.streamResourceContent", { requestId: p.requestId }, s).then(
            (r) => text(p.requestId, r.bufferedData),
            () => {},
          );
      }
      if (m === "Network.dataReceived") text(p.requestId, p.data);
      if (m === "Network.eventSourceMessageReceived") onText?.(p.data, Date.now());
      if (m === "Network.webSocketFrameReceived")
        onText?.(p.response.opcode === 2 ? x.decode(p.response.payloadData) : p.response.payloadData, Date.now());
      if (["Network.loadingFinished", "Network.loadingFailed", "Network.webSocketClosed"].includes(m)) {
        streams.delete(p.requestId);
        if (!closing) onEnd?.("closed", Date.now());
      }
    });
    c.onclose(() => {
      if (!closing) onEnd?.("connection to the browser lost", Date.now());
    });
    await c.send("Network.enable", {}, s);
    await pace(acct.program.name);
    const at = Date.now(),
      nav = await c.send("Page.navigate", { url }, s, 30000);
    log({ who: acct.ref, method: "VISIT", url: redact(url), status: nav.errorText ? 0 : 200 });
    if (nav.errorText) {
      await close();
      return { at, error: nav.errorText };
    }
    const live = () => [...streams.values()].find((x) => x.live);
    while (!live() && Date.now() - at < ms) await sleep(50);
    if (!live()) {
      await close();
      return { at, error: `the page opened no stream with "${watch}" in its address` };
    }
    return { at, status: 200, stream: live().url, close };
  } catch (e) {
    await close();
    throw e;
  }
}

/** First account = owner. The others (and anonymous) send the same request, one by one. */
export async function compare(accts, url, { anon = false, watchers = {}, ...opt } = {}) {
  if (accts.length + (anon ? 1 : 0) < 2) fail("Pick at least two: an owner and someone to compare with");
  if (new Set(accts.map((a) => a.ref)).size !== accts.length) fail("Each account can take part only once");
  if (accts.some((a) => a.program.name !== accts[0].program.name)) fail("Only compare accounts of the same program");
  if (opt.write || !SAFE.has((opt.method || "GET").toUpperCase()))
    fail("Comparing only works with GET, HEAD or OPTIONS. To write, use: hb as");
  const out = [];
  for (const a of accts)
    out.push(
      await send(a, url, { ...opt, watcher: watchers[a.ref] }).catch((e) => ({ who: a.label, ref: a.ref, error: e.message })),
    );
  if (anon)
    out.push(
      await send(accts[0], url, { ...opt, anon: true }).catch((e) => ({ who: "anonymous", anon: true, error: e.message })),
    );
  return out.map((r, i) => (i ? { ...r, verdict: judge(out[0], r) } : r));
}
