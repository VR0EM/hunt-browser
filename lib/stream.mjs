// Live data: streams we open ourselves, and streams the app opens on its own page.
import { randomBytes } from "node:crypto";
import { sleep } from "./cdp.mjs";
import { SAFE } from "./graphql.mjs";
import { target } from "./request.mjs";
import { fail, log, outOfScope, redact } from "./store.mjs";
import { appAuth, connect } from "./watcher.mjs";
import { lan, openWorker, pace, settle } from "./worker.mjs";

/** Turns a ws(s) address into http(s), so the same scope check applies. */
const asHttp = (url) => url.replace(/^ws(s?):/i, "http$1:");

/**
 * Opens a stream as this account and keeps reading it: a streaming fetch (also server-sent events) or a WebSocket.
 * onText gets every piece of text with its arrival time; onEnd is called once when the stream stops.
 */
export async function openStream(
  acct,
  input,
  { socket = false, method = "GET", body, headers = {}, auth = false, say = [], write = false, watcher, onText, onEnd } = {},
) {
  const url = target(acct.program, asHttp(input)),
    { origin } = new URL(url);
  if ((!SAFE.has(method) || say.length) && !write) fail("This stream can change data. Pass write: true if you want that.");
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
      headers: { Accept: "text/event-stream, */*", ...acct.program.rules?.headers, ...extra, ...headers },
      ...(body != null ? { body } : {}),
    };
    const emit = `const emit=(o)=>globalThis[${JSON.stringify(name)}](JSON.stringify(o));`;
    const script = socket
      ? `new Promise((done)=>{${emit}const w=new WebSocket(${JSON.stringify(url.replace(/^http/, "ws"))});w.binaryType="arraybuffer";let live=false;w.onopen=()=>{live=true;for(const x of ${JSON.stringify(say)})w.send(x);done({status:101})};w.onerror=()=>done({error:"the WebSocket did not open"});setTimeout(()=>{if(w.readyState===0){w.onclose=w.onerror=null;w.close();done({error:"the WebSocket did not open within 5 seconds",hangs:true})}},5000);w.onmessage=(e)=>emit({text:typeof e.data==="string"?e.data:new TextDecoder().decode(e.data)});w.onclose=(e)=>live&&emit({end:"closed ("+e.code+")"});globalThis.hbKeep=w})`
      : `(async()=>{${emit}try{const r=await fetch(${JSON.stringify(url)},${JSON.stringify(init)});if(r.ok&&r.body)(async()=>{const d=r.body.getReader(),t=new TextDecoder();for(;;){const{done,value}=await d.read();if(done)break;emit({text:t.decode(value,{stream:true})})}emit({end:"closed by the server"})})().catch((e)=>emit({end:String(e.message||e)}));return{status:r.status}}catch(e){return{error:String(e.message||e)}}})()`;
    const go = async () => {
      w.real = lan.has(origin);
      await settle(w, origin, acct.label);
      return (await c.send("Runtime.evaluate", { expression: script, awaitPromise: true, returnByValue: true }, s, 30000)).result
        .value;
    };
    await pace(acct.program);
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
      ...(v.error ? { error: redact(v.error) } : {}),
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
export async function visit(acct, input, { watch, onText, onLive, onEnd, ms = 15000 } = {}) {
  const url = target(acct.program, input),
    c = await connect(acct),
    streams = new Map();
  let closing = false,
    targetId;
  const close = async () => {
    closing = true;
    if (targetId) await c.send("Target.closeTarget", { targetId }).catch(() => {});
    c.close();
  };
  try {
    ({ targetId } = await c.send("Target.createTarget", { url: "about:blank" }, undefined, 45000));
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
      if (m === "Network.webSocketCreated" && wanted(p.url)) open(p.requestId, p.url);
      if (m === "Network.requestWillBeSent" && ["XHR", "Fetch", "EventSource"].includes(p.type) && wanted(p.request.url))
        open(p.requestId, p.request.url);
      const x = streams.get(p.requestId);
      if (!x) return;
      if (m === "Network.webSocketHandshakeResponseReceived") {
        x.live = p.response.status === 101;
        if (x.live) onLive?.();
      }
      if (m === "Network.responseReceived") {
        x.live = p.response.status < 400;
        if (x.live) onLive?.();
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
        if (!closing && x.live && ![...streams.values()].some((o) => o.live)) onEnd?.("closed", Date.now());
      }
    });
    c.onclose(() => {
      if (!closing) onEnd?.("connection to the browser lost", Date.now());
    });
    await c.send("Network.enable", {}, s);
    await pace(acct.program);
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
