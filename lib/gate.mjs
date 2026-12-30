// CDP access per account: every tool (Playwright, hb, anything else) only sees the tabs of that one account.
// Other accounts, the password manager, the settings and your files do not exist for that tool. What is not listed here is
// not allowed.
import fs from "node:fs";
import path from "node:path";
import WebSocket from "ws";
import { INTERNAL, MARK_HOST, internal } from "./engine.mjs";
import { HOME, account, proxyFor } from "./store.mjs";

const GONE = "That session does not belong to this account";
/** The only folder a connected tool may upload files from. */
export const UPLOADS = path.join(HOME, "uploads");

// Commands about the browser. The replies and events are filtered below.
const BROWSER = new Set([
  "Browser.getVersion",
  "Browser.getWindowForTarget",
  "Target.setDiscoverTargets",
  "Target.setAutoAttach",
  "Target.getTargets",
  "Target.getTargetInfo",
  "Target.getBrowserContexts",
  "Target.attachToTarget",
  "Target.detachFromTarget",
  "Target.activateTarget",
  "Target.closeTarget",
  "Target.createTarget",
  "Target.createBrowserContext",
  "Target.disposeBrowserContext",
]);
// Commands inside one tab.
const TAB = new Set(
  "Accessibility Animation Audits CSS DOM DOMDebugger DOMSnapshot DOMStorage Debugger Emulation Fetch HeapProfiler IO Input Inspector Log Network Overlay Page Performance PerformanceTimeline Profiler Runtime ServiceWorker WebAudio WebAuthn".split(
    " ",
  ),
);
// These act on the whole profile, on your files or on our own marker, although they are asked inside a tab.
const REFUSED = {
  "Network.clearBrowserCookies": "delete cookies one by one with Network.deleteCookies",
  "Storage.getCookies": "use Network.getCookies in a tab",
  "Storage.setCookies": "use Network.setCookies in a tab",
  "Storage.clearCookies": "delete cookies one by one with Network.deleteCookies",
};
// Playwright asks this when it connects. We say yes and leave the downloads where Brave puts them.
const IGNORED = new Set(["Browser.setDownloadBehavior", "Page.setDownloadBehavior"]);

const webUrl = (url) => {
  if (url === undefined || url === "" || url === "about:blank") return true;
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) && !onMarker({ domain: u.hostname });
  } catch {
    return false;
  }
};
/** Does this cookie touch the marker that tells accounts apart? */
const onMarker = (c) => {
  const domain = String(c?.domain ?? "").replace(/^\.+/, "");
  try {
    // Through URL, because Brave also reads other spellings of the same name.
    return [domain && `https://${domain}`, c?.url]
      .filter(Boolean)
      .some((u) => new URL(u).hostname.replace(/\.+$/, "").endsWith(MARK_HOST));
  } catch {
    return true;
  }
};
const uploadable = (file) => {
  try {
    const real = fs.realpathSync(file);
    return fs.statSync(real).isFile() && real.startsWith(fs.realpathSync(UPLOADS) + path.sep);
  } catch {
    return false;
  }
};
/** Pasting would show the tool what you copied last, for example a password. */
function pastes(p) {
  const key = (name, number) => name.test(p.code) || name.test(p.key) || p.windowsVirtualKeyCode === number;
  if (Array.isArray(p.commands) && p.commands.some((c) => /paste|yank/i.test(c))) return true;
  if (key(/^(KeyV|V)$/i, 86) && p.modifiers & 6) return true; // Ctrl or Cmd
  if (key(/^Insert$/i, 45) && p.modifiers & 8) return true; // Shift
  return /^Paste$/i.test(p.code) || /^Paste$/i.test(p.key);
}
/** Scripts that wait for the next page must not run when that page is a setting, an extension or a file. */
export const onlyOnPages = (source) => `if(${INTERNAL}.test(location.href))throw "not here";${source}`;
/** Why this command may not run inside a tab, or null. */
export function refusal(method, p = {}) {
  if (REFUSED[method]) return `${method} does not work per account; ${REFUSED[method]}`;
  if (!TAB.has(method.split(".")[0])) return `${method} is not allowed here`;
  if (["Page.navigate", "Network.loadNetworkResource", "Fetch.continueRequest"].includes(method) && !webUrl(p.url))
    return "Only http and https pages can be opened here";
  if (method === "Page.addScriptToEvaluateOnLoad")
    return `${method} is not allowed here; use Page.addScriptToEvaluateOnNewDocument`;
  if (method === "Debugger.setBreakpointByUrl" && p.condition) return "A breakpoint by address cannot have a condition here";
  const cookies = { "Network.setCookie": [p], "Network.deleteCookies": [p], "Network.setCookies": p.cookies }[method];
  if (cookies && (!Array.isArray(cookies) || cookies.some(onMarker))) return `Cookies of ${MARK_HOST} belong to hunt-browser`;
  const files = method === "DOM.setFileInputFiles" ? p.files : method === "Input.dispatchDragEvent" ? p.data?.files : null;
  if (files && (!Array.isArray(files) || !files.every(uploadable))) return `Files to upload must be in ${UPLOADS}`;
  if (method === "Input.dispatchKeyEvent" && pastes(p))
    return "Pasting from your clipboard is not allowed; type the text instead";
  return null;
}

export function gate(client, engine, ref, touch) {
  const up = new WebSocket(engine.wsUrl, { perMessageDeflate: false, maxPayload: 512e6 });
  const sessions = new Map(), // sessionId -> targetId
    contexts = new Set(), // separate empty sessions made by this client
    ours = new Set(), // targets that are ours without a marker: in those contexts, or a frame or worker of one of our tabs
    shown = new Set(), // targets this client knows about
    waiting = new Map(), // our message id -> what the client asked
    follows = new Set(); // sessions where the client itself asked for page events
  let seq = 0,
    chain = Promise.resolve(),
    early = [];
  const toClient = (o) => client.readyState === 1 && client.send(typeof o === "string" ? o : JSON.stringify(o));
  const toBrave = (o) => (up.readyState === 1 ? up.send(JSON.stringify(o)) : early?.push(o));
  const within = (sessionId) => (sessionId ? { sessionId } : {});
  /** A command of our own; nobody waits for the reply. */
  const tell = (method, params, sessionId) => toBrave({ id: ++seq, method, params, ...within(sessionId) });
  /** A question of our own; undefined if Brave refuses. */
  const query = (method, params, sessionId) =>
    new Promise((done) => {
      waiting.set(++seq, { done, sessionId });
      toBrave({ id: seq, method, params, ...within(sessionId) });
    });
  up.on("open", () => {
    const e = early;
    early = null;
    for (const o of e) toBrave(o);
  });

  const allowed = async (id) =>
    ours.has(id) || ((shown.has(id) || (await engine.mayShow(id, client))) && (await engine.refOf(id)) === ref);
  const mine = async (t) => {
    if (internal(t.url)) return false;
    if (t.browserContextId && contexts.has(t.browserContextId)) ours.add(t.targetId);
    return ours.has(t.targetId) || (t.type === "page" && (await allowed(t.targetId)));
  };
  /**
   * From here on Brave tells us, on this same connection, when the tab goes somewhere else. The engine hears that too, but on its own
   * connection: answers from the next page could reach us before its warning.
   */
  const watch = (sessionId) => tell("Page.enable", {}, sessionId);
  /** A tab or frame that went to a settings page, an extension or a file: from then on this client has no part in it. */
  const leave = (id) => {
    for (const [sessionId, targetId] of sessions)
      if (targetId === id) {
        sessions.delete(sessionId);
        follows.delete(sessionId);
        // What is still on its way may come from the new page, so nobody gets to see it.
        for (const [n, q] of waiting)
          if (q.sessionId === sessionId) {
            waiting.delete(n);
            if (q.done) q.done();
            else toClient({ id: q.id, error: { code: -32000, message: GONE }, sessionId });
          }
        tell("Target.detachFromTarget", { sessionId });
        toClient({ method: "Target.detachedFromTarget", params: { sessionId, targetId } });
      }
    ours.delete(id);
    if (shown.delete(id)) toClient({ method: "Target.targetDestroyed", params: { targetId: id } });
  };
  const unwatch = engine.onLeave(leave);
  const end = () => {
    unwatch();
    engine.dropHelpers(client).catch(() => {});
    client.close();
    up.close();
  };
  up.on("close", end).on("error", end);
  client.on("close", end).on("error", end);

  async function ask(m) {
    const { id, method, sessionId } = m,
      p = { ...m.params };
    const reply = (result) => toClient({ id, result, ...within(sessionId) }),
      deny = (message) => toClient({ id, error: { code: -32000, message }, ...within(sessionId) }),
      pass = () => {
        // Our own number, so two questions with the same id can never get each other's answer.
        waiting.set(++seq, { id, method, sessionId, targetId: p.targetId });
        toBrave({ id: seq, method, params: p, ...within(sessionId) });
      };
    if (sessionId && !sessions.has(sessionId)) return deny(GONE);
    if (IGNORED.has(method)) return reply({});
    if (!BROWSER.has(method)) {
      const why = refusal(method, p) || (sessionId ? null : `${method} is not allowed here`);
      if (why) return deny(why);
      if (method === "Page.enable") follows.add(sessionId);
      if (method === "Page.disable") {
        follows.delete(sessionId); // Brave keeps telling us; we stop passing it on
        return reply({});
      }
      if (method === "Page.addScriptToEvaluateOnNewDocument") p.source = onlyOnPages(p.source);
      if (method === "Page.reload" && p.scriptToEvaluateOnLoad) p.scriptToEvaluateOnLoad = onlyOnPages(p.scriptToEvaluateOnLoad);
      if (method === "Page.navigateToHistoryEntry") {
        const history = await query("Page.getNavigationHistory", {}, sessionId),
          entry = history?.entries.find((e) => e.id === p.entryId);
        if (!entry || !webUrl(entry.url)) return deny("Only http and https pages can be opened here");
      }
      return pass();
    }
    if (method === "Target.createTarget") {
      if (!webUrl(p.url)) return deny("Only http and https pages can be opened here");
      if (p.browserContextId) return contexts.has(p.browserContextId) ? pass() : deny("Unknown context");
      const targetId = await engine.open(ref, p.url || "about:blank", p.helper === true ? client : undefined);
      shown.add(targetId);
      return reply({ targetId });
    }
    if (method === "Target.createBrowserContext") {
      // The program's proxy, not one the client picks. The debugging port never goes through it: a proxy would open that door again.
      const via = proxyFor(account(ref).program)?.address,
        params = { disposeOnDetach: true };
      if (via) Object.assign(params, { proxyServer: `http://${via}`, proxyBypassList: `<-loopback>;*:${engine.port}` });
      waiting.set(++seq, { id, method });
      return toBrave({ id: seq, method, params, ...within(sessionId) });
    }
    if (method === "Target.disposeBrowserContext" && !contexts.has(p.browserContextId)) return deny("Unknown context");
    if (method === "Target.detachFromTarget" && !sessions.has(p.sessionId)) return deny(GONE);
    if (method === "Target.setAutoAttach" || method === "Target.attachToTarget") p.flatten = true; // the only form we can filter
    if (method === "Target.attachToTarget" && !p.targetId) return deny("Which tab?");
    if (p.targetId && !(await allowed(p.targetId))) return deny("That tab does not belong to this account");
    pass();
  }
  client.on("message", (raw) => {
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return end();
    }
    if (!m || !Number.isInteger(m.id) || typeof m.method !== "string" || (m.params && typeof m.params !== "object")) return end();
    touch();
    ask(m).catch((e) => toClient({ id: m.id, error: { code: -32000, message: e.message }, ...within(m.sessionId) }));
  });

  async function answer(m) {
    const q = waiting.get(m.id);
    if (!q) return; // the reply to a command of our own
    waiting.delete(m.id);
    if (q.done) return q.done(m.result);
    m.id = q.id;
    const r = m.result;
    if (r && q.method === "Page.getNavigationHistory") {
      const web = (e) => webUrl(e.url);
      r.currentIndex = r.entries.slice(0, r.currentIndex).filter(web).length;
      r.entries = r.entries.filter(web);
    }
    if (r && q.method === "Target.createBrowserContext") contexts.add(r.browserContextId);
    if (r && q.method === "Target.createTarget") {
      ours.add(r.targetId);
      shown.add(r.targetId);
    }
    if (r && q.method === "Target.attachToTarget") {
      watch(r.sessionId);
      // Look again: the human may have opened a settings page in this tab in the meantime.
      if (!(await allowed(q.targetId))) {
        sessions.delete(r.sessionId);
        tell("Target.detachFromTarget", { sessionId: r.sessionId });
        return toClient({ id: q.id, error: { code: -32000, message: "That tab does not belong to this account" } });
      }
      sessions.set(r.sessionId, q.targetId);
    }
    if (r && q.method === "Target.getBrowserContexts") m.result = { browserContextIds: [...contexts] };
    if (r && q.method === "Target.getTargets") {
      const keep = [];
      for (const t of r.targetInfos) if (await mine(t)) keep.push(t);
      for (const t of keep) shown.add(t.targetId);
      r.targetInfos = keep;
    }
    toClient(m);
  }
  async function handle(raw) {
    const m = JSON.parse(raw);
    if (m.id !== undefined) return answer(m);
    if (m.sessionId && !sessions.has(m.sessionId)) return;
    const { method, params: p } = m,
      t = p?.targetInfo;
    if (method === "Target.attachedToTarget") {
      // A frame or worker of our own tab belongs to it, unless it is a piece of an extension. A page needs the right marker.
      const child = m.sessionId && t.type !== "page" && !internal(t.url);
      if (child) ours.add(t.targetId);
      if (child || sessions.has(p.sessionId) || (await mine(t))) {
        if (!sessions.has(p.sessionId) && /^(page|iframe)$/.test(t.type)) watch(p.sessionId);
        sessions.set(p.sessionId, t.targetId);
        shown.add(t.targetId);
        return toClient(raw);
      }
      if (p.waitingForDebugger) tell("Runtime.runIfWaitingForDebugger", {}, p.sessionId);
      return tell("Target.detachFromTarget", { sessionId: p.sessionId }, m.sessionId);
    }
    if (method === "Target.detachedFromTarget") {
      follows.delete(p.sessionId);
      return sessions.delete(p.sessionId) && toClient(raw);
    }
    if (method === "Page.frameStartedNavigating" && internal(p.url) && sessions.get(m.sessionId) === p.frameId) {
      engine.leaving(p.frameId); // first: then nobody can connect to it again either
      return leave(p.frameId);
    }
    if (/^Page\.(?!screencast)/.test(method) && !follows.has(m.sessionId)) return;
    if (method === "Target.targetCreated" || method === "Target.targetInfoChanged") {
      if (internal(t.url)) return leave(t.targetId);
      if (!(await mine(t))) return;
      const first = !shown.has(t.targetId);
      shown.add(t.targetId);
      return toClient(first && method !== "Target.targetCreated" ? { ...m, method: "Target.targetCreated" } : raw);
    }
    if (method === "Target.targetDestroyed" || method === "Target.targetCrashed") {
      if (method === "Target.targetDestroyed") ours.delete(p.targetId);
      return shown.delete(p.targetId) && toClient(raw);
    }
    if (m.sessionId) toClient(raw);
  }
  up.on("message", (d) => {
    const raw = d.toString();
    chain = chain.then(() => handle(raw)).catch(end);
  });
  return end;
}
