// CDP access per account: every tool (Playwright, hb, anything else) only sees the tabs of that one account.
// Other accounts, the password manager and the settings do not exist for that tool. What is not listed here is not allowed.
import WebSocket from "ws";

const PASS = new Set([
  "Browser.getVersion",
  "Browser.setDownloadBehavior",
  "Target.setDiscoverTargets",
  "Target.setAutoAttach",
  "Target.detachFromTarget",
  "Target.getBrowserContexts",
]);
const TARGETED = new Set([
  "Target.attachToTarget",
  "Target.activateTarget",
  "Target.closeTarget",
  "Target.getTargetInfo",
  "Browser.getWindowForTarget",
]);
const COOKIES = new Set(["Storage.getCookies", "Storage.setCookies", "Storage.clearCookies"]); // act on the whole profile, not on one account
const OWN = 1e9; // our own message ids

export function gate(client, engine, ref, touch) {
  const up = new WebSocket(engine.wsUrl, { perMessageDeflate: false, maxPayload: 512e6 });
  const sessions = new Set(),
    contexts = new Set(),
    shown = new Set(),
    pending = new Map();
  let own = OWN,
    chain = Promise.resolve(),
    early = [];
  const toClient = (o) => client.readyState === 1 && client.send(typeof o === "string" ? o : JSON.stringify(o));
  const toBrave = (o) => (up.readyState === 1 ? up.send(JSON.stringify(o)) : early?.push(o));
  up.on("open", () => {
    const e = early;
    early = null;
    for (const o of e) toBrave(o);
  });
  const end = () => {
    client.close();
    up.close();
  };
  up.on("close", end).on("error", end);
  client.on("close", end).on("error", end);
  const allowed = async (id) => (shown.has(id) && !engine.tabs.has(id) ? true : (await engine.refOf(id)) === ref);
  const mine = async (t) =>
    (t.browserContextId && contexts.has(t.browserContextId)) || (t.type === "page" && (await allowed(t.targetId)));

  client.on("message", async (raw) => {
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return end();
    }
    touch();
    const deny = (message) =>
        toClient({ id: m.id, error: { code: -32000, message }, ...(m.sessionId ? { sessionId: m.sessionId } : {}) }),
      reply = (result) => toClient({ id: m.id, result, ...(m.sessionId ? { sessionId: m.sessionId } : {}) });
    try {
      const p = m.params || {},
        { method } = m;
      if (!Number.isInteger(m.id) || m.id < 0 || m.id >= OWN || typeof method !== "string") return end();
      if (m.sessionId && !sessions.has(m.sessionId)) return deny("That session does not belong to this account");
      if (COOKIES.has(method)) return deny(`${method} does not work per account; use Network.getCookies in a tab`);
      if (method === "Target.createTarget" && !p.browserContextId) {
        const id = await engine.open(ref, p.url || "about:blank");
        shown.add(id);
        return reply({ targetId: id });
      }
      if (method === "Target.createTarget" || method === "Target.disposeBrowserContext")
        return contexts.has(p.browserContextId) ? (pending.set(m.id, method), toBrave(m)) : deny("Unknown context");
      if (method === "Target.createBrowserContext" || method === "Target.getTargets") {
        pending.set(m.id, method);
        return toBrave(m);
      }
      if (TARGETED.has(method)) {
        if (p.targetId && !shown.has(p.targetId) && !(await allowed(p.targetId)))
          return deny("That tab does not belong to this account");
        pending.set(m.id, method);
        return toBrave(m);
      }
      if (/^(Target|Browser)\./.test(method) ? PASS.has(method) : m.sessionId) return toBrave(m);
      deny(`${method} is not allowed here`);
    } catch (e) {
      deny(e.message);
    }
  });

  const handle = async (raw) => {
    const m = JSON.parse(raw);
    if (m.id >= OWN) return;
    if (m.id !== undefined) {
      const method = pending.get(m.id);
      pending.delete(m.id);
      if (method && m.result) {
        if (method === "Target.createBrowserContext") contexts.add(m.result.browserContextId);
        if (method === "Target.createTarget") shown.add(m.result.targetId);
        if (method === "Target.attachToTarget") sessions.add(m.result.sessionId);
        if (method === "Target.getTargets") {
          const keep = [];
          for (const t of m.result.targetInfos)
            if (await mine(t)) {
              keep.push(t);
              shown.add(t.targetId);
            }
          m.result.targetInfos = keep;
          return toClient(m);
        }
      }
      return toClient(raw);
    }
    if (m.sessionId && !sessions.has(m.sessionId)) return;
    const { method, params: p } = m;
    if (method === "Target.attachedToTarget") {
      // A child (iframe, worker) of a tab of this account belongs to it; a separate target only with the right marker.
      if (
        m.sessionId
          ? p.targetInfo.type !== "page" || (await mine(p.targetInfo))
          : sessions.has(p.sessionId) || (await mine(p.targetInfo))
      ) {
        sessions.add(p.sessionId);
        shown.add(p.targetInfo.targetId);
        return toClient(raw);
      }
      if (p.waitingForDebugger) toBrave({ id: ++own, method: "Runtime.runIfWaitingForDebugger", sessionId: p.sessionId });
      return toBrave({
        id: ++own,
        method: "Target.detachFromTarget",
        params: { sessionId: p.sessionId },
        ...(m.sessionId ? { sessionId: m.sessionId } : {}),
      });
    }
    if (method === "Target.detachedFromTarget") {
      if (sessions.delete(p.sessionId)) toClient(raw);
      return;
    }
    if (method === "Target.targetCreated" || method === "Target.targetInfoChanged") {
      if (await mine(p.targetInfo)) {
        const first = !shown.has(p.targetInfo.targetId);
        shown.add(p.targetInfo.targetId);
        toClient(first && method !== "Target.targetCreated" ? { ...m, method: "Target.targetCreated" } : raw);
      }
      return;
    }
    if (method === "Target.targetDestroyed" || method === "Target.targetCrashed") {
      if (shown.delete(p.targetId)) toClient(raw);
      return;
    }
    if (!m.sessionId) return;
    toClient(raw);
  };
  up.on("message", (d) => {
    const raw = d.toString();
    chain = chain.then(() => handle(raw)).catch(end);
  });
  return end;
}
