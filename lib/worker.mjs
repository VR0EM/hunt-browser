// The tabs our own requests are sent from: one per account, or a separate empty session for a request without a login.
import { randomBytes } from "node:crypto";
import { sleep } from "./cdp.mjs";
import { fail, outOfScope } from "./store.mjs";
import { connect } from "./watcher.mjs";

const GAP = 250; // ms between two requests to the same program (max 4 per second)
const last = new Map();
/** Keeps to a calm pace, however many accounts take part. The program's own rules can only make it slower. */
export async function pace({ name, rules }) {
  const at = Math.max(Date.now(), (last.get(name) || 0) + Math.max(GAP, 1000 / (rules?.rate || Infinity)));
  last.set(name, at);
  if (at > Date.now()) await sleep(at - Date.now());
}

// One empty worker tab per account for all requests of a command, so tabs do not keep flashing by.
const workers = new Map();
/** Servers on the local network: Brave treats those differently, see send() in request.mjs. */
export const lan = new Set();
export function worker(acct) {
  if (!workers.has(acct.ref))
    workers.set(
      acct.ref,
      openWorker(acct).then(
        (w) => {
          w.c.onclose(() => workers.delete(acct.ref)); // after a pause or restart the next request opens a new one
          return w;
        },
        (e) => {
          workers.delete(acct.ref);
          throw e;
        },
      ),
    );
  return workers.get(acct.ref);
}
export async function openWorker(acct, anon = false) {
  const prog = acct.program,
    c = await connect(acct);
  let ctx, targetId;
  const close = async () => {
    if (targetId) await c.send("Target.closeTarget", { targetId }).catch(() => {});
    if (ctx) await c.send("Target.disposeBrowserContext", { browserContextId: ctx }).catch(() => {});
    c.close();
  };
  try {
    if (anon) ctx = (await c.send("Target.createBrowserContext", {})).browserContextId; // the gate adds the program's proxy
    ({ targetId } = await c.send(
      "Target.createTarget",
      { url: "about:blank", ...(ctx ? { browserContextId: ctx, hidden: true } : { helper: true }) },
      undefined,
      45000,
    ));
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
              ? (w.blocked.add(URL.parse(u)?.host || "an invalid address"),
                c.send("Fetch.failRequest", { ...id, errorReason: "BlockedByClient" }, s))
              : c.send("Fetch.continueRequest", id, s);
      done.catch(() => {});
    });
    await c.send("Network.enable", {}, s);
    await c.send("Network.setBypassServiceWorker", { bypass: true }, s);
    await c.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, s);
    w.close = close;
    return w;
  } catch (e) {
    await close();
    throw e;
  }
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
export async function settle(w, origin, who) {
  if (w.page?.startsWith(`${origin}/`)) return;
  try {
    await blank(w, origin, who);
  } catch (e) {
    w.page = null; // so the next request starts again
    throw e;
  }
}
async function blank(w, origin, who) {
  const { c, s } = w;
  await c.send("Emulation.setScriptExecutionDisabled", { value: w.real }, s);
  await c.send("Page.setBypassCSP", { enabled: w.real }, s);
  w.page = `${origin}/.hb-${randomBytes(6).toString("hex")}`;
  const nav = await c.send("Page.navigate", { url: w.page }, s);
  if (nav.errorText) fail(`${who}: ${nav.errorText}`);
  for (let i = 0; i < 40; i++) {
    if (
      (await c.send("Runtime.evaluate", { expression: "location.href+document.readyState" }, s)).result.value ===
      w.page + "complete"
    )
      break;
    await sleep(50);
  }
  const here = (await c.send("Runtime.evaluate", { expression: "location.origin" }, s)).result.value;
  if (here !== origin)
    fail(`${who}: ${origin} sends every page to ${here}, so requests cannot be sent from it. Use the final address.`);
  // The page's own scripts were skipped while loading; from here on ours need event handlers (WebSocket).
  if (w.real) await c.send("Emulation.setScriptExecutionDisabled", { value: false }, s);
}
