// Listens to the API requests an app makes itself, and borrows the login headers it uses.
import { Cdp, sleep } from "./cdp.mjs";
import { endpoint } from "./client.mjs";
import { graphql } from "./graphql.mjs";
import { outOfScope } from "./store.mjs";

const AUTH = /^(authorization|x-[\w-]*(auth|token|csrf|xsrf|api-?key|session)[\w-]*|csrf-token|xsrf-token)$/i;
/** Connection that only sees the tabs of this account. */
export const connect = async (acct) => Cdp.connect(await endpoint(acct.ref));

/** Follows the in-scope API requests (fetch/XHR) in all tabs of an account. */
export class Watcher {
  requests = [];
  auth = new Map();
  #sessions = new Map();
  #byId = new Map();
  /** `keep`: how many requests to remember. `code`: an AppCode that also reads the app's scripts. */
  static async start(acct, { keep = 300, code } = {}) {
    const w = new Watcher();
    w.code = code;
    w.keep = keep;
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
      await this.code?.follow(this.cdp, sessionId).catch(() => {}); // without it stored queries just stay unknown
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
      if (names.length) this.auth.set(new URL(p.request.url).origin, Object.fromEntries(names));
      const body = jsonBody(p.request);
      const r = {
        id: `${sessionId}:${p.requestId}`,
        t: Date.now(),
        method: p.request.method,
        url: p.request.url,
        status: 0,
        type: "",
        op: operation(p.request.url, body),
        ...(body ? { body } : {}), // only in memory
        auth: names.map(([k]) => k),
      };
      this.#byId.set(r.id, r);
      this.requests.push(r);
      if (this.requests.length > this.keep) this.#byId.delete(this.requests.shift().id);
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
const BODY = 200_000; // characters; a longer question is not repeated
function jsonBody(req) {
  const type = req.headers["Content-Type"] || req.headers["content-type"] || "";
  return req.postData?.length <= BODY && /json/i.test(type) ? req.postData : "";
}
/** The name of a GraphQL operation, in the body or in the address. */
const operation = (url, body) => (graphql(body)?.name || new URL(url).searchParams.get("operationName") || "").slice(0, 60);

/** Login headers (Authorization, CSRF, ...) that the app itself sends to this address. Only in memory. */
export async function appAuth(acct, url, watcher) {
  const { origin } = new URL(url);
  const w = watcher || (await Watcher.start(acct));
  try {
    if (!w.auth.has(origin) && !w.tried?.has(origin)) {
      (w.tried ??= new Set()).add(origin);
      await w.reload();
    }
    return w.auth.get(origin) || {};
  } finally {
    if (!watcher) w.stop();
  }
}
