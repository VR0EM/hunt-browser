// Knows which account every tab belongs to and opens tabs in the right account.
//
// Brave does not say over CDP which container a tab is in, and an unknown container name silently opens outside every
// container. So each container gets one marker cookie on a domain that cannot exist (.invalid, so it is never sent).
// We re-read that marker from the tab itself every time; without the right marker we do nothing.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as B from "./brave.mjs";
import { Cdp, sleep } from "./cdp.mjs";
import * as S from "./store.mjs";

export const MARK_HOST = "hunt-browser.invalid";
const MARK = `https://${MARK_HOST}/`,
  OUTSIDE = "-";
const SECRET = path.join(S.HOME, "marker.key");
const SESSIONS = path.join(S.HOME, "sessions.json");
const web = (u) => /^(https?:|about:blank)/.test(u);
/** Settings, extensions, developer tools and files: never part of an account. */
export const internal = (u) =>
  /^(blob:|filesystem:)?(chrome|brave|chrome-extension|chrome-untrusted|chrome-search|devtools|file|view-source):/i.test(u);

export class Engine {
  tabs = new Map(); // targetId -> { url, title, session, ref }
  paused = false;
  login = null;
  epoch = 0; // epoch changes when existing connections become invalid
  #cookies = new Map();
  #restore = new Map();
  #starting;
  #info;
  #base;
  #busy = Promise.resolve();
  #pausing;
  #resuming;
  #secret;
  #old = false; // markers from before they were signed; accepted once, while starting
  #up = false;
  #leavers = new Set();
  constructor(base, onExit) {
    this.#base = base;
    this.onExit = onExit;
    try {
      this.#restore = new Map(Object.entries(JSON.parse(fs.readFileSync(SESSIONS, "utf8"))));
    } catch {
      /* no saved sessions */
    }
    this.#cookies = new Map(this.#restore);
    try {
      this.#secret = fs.readFileSync(SECRET, "utf8");
    } catch {
      this.#secret = randomBytes(32).toString("hex");
      this.#old = true;
    }
  }
  /** Calls f with the id of every tab or frame that turns into an internal page. Returns a function that stops this. */
  onLeave(f) {
    this.#leavers.add(f);
    return () => this.#leavers.delete(f);
  }
  get running() {
    return !!this.#info;
  }
  get wsUrl() {
    return this.#info?.ws;
  }
  get port() {
    return this.#info?.port;
  }
  /** Did the proxy setting change since Brave started? */
  get stale() {
    return this.running && (this.#info.pac !== B.pac() || this.#info.pins !== B.pins());
  }

  start() {
    return (this.#starting ??= this.#start().finally(() => {
      this.#starting = null;
    }));
  }
  async #start() {
    if (this.running) return;
    this.#info = await B.launch(this.#base.config);
    try {
      await this.#connect();
      await this.#sidebar();
      await this.#bringBack();
      if (this.#old) {
        fs.writeFileSync(SECRET, this.#secret, { mode: 0o600 });
        setTimeout(() => (this.#old = false), 15_000).unref(); // Brave can be slow to restore the other tabs
      }
      this.#up = true;
    } catch (e) {
      this.#info = null;
      throw e;
    }
  }
  async #connect() {
    const c = (this.cdp = await Cdp.connect(this.#info.ws));
    this.tabs.clear();
    this.epoch++;
    c.on((e) => this.#event(e));
    c.onclose(() => {
      if (this.cdp === c && !this.paused) this.#gone();
    });
    await c.send("Target.setDiscoverTargets", { discover: true });
    await Promise.all((await c.send("Target.getTargets")).targetInfos.map((t) => this.#seen(t)));
  }
  #event({ method, params: p }) {
    if (method === "Target.targetInfoChanged" && internal(p.targetInfo.url)) return this.#left(p.targetInfo.targetId);
    if (method === "Target.targetCreated" || method === "Target.targetInfoChanged") this.#seen(p.targetInfo).catch(() => {});
    if (method === "Target.targetDestroyed") this.tabs.delete(p.targetId);
  }
  /** The human went to a settings page or an extension in this tab. */
  #left(id) {
    const t = this.tabs.get(id);
    this.tabs.delete(id);
    if (t?.session) this.cdp.send("Target.detachFromTarget", { sessionId: t.session }).catch(() => {});
    for (const f of this.#leavers) f(id);
  }
  async #seen(t) {
    if (t.type !== "page" || !web(t.url)) return;
    const have = this.tabs.get(t.targetId);
    if (have) {
      have.url = t.url;
      have.title = t.title;
      return have.ready;
    }
    const tab = { id: t.targetId, url: t.url, title: t.title, ref: null };
    this.tabs.set(t.targetId, tab);
    tab.ready = (async () => {
      try {
        tab.session = (
          await this.cdp.send("Target.attachToTarget", { targetId: t.targetId, flatten: true }, undefined, 5000)
        ).sessionId;
        await this.refOf(t.targetId);
        // Brave can be slow to restore a tab; its session cookies are put back whenever it comes.
        if (this.#up && this.#restore.has(tab.ref) && /^http/.test(t.url) && !t.url.startsWith(this.#base.origin)) {
          await this.#fill(tab);
          await this.cdp.send("Page.reload", {}, tab.session);
        }
      } catch {
        this.tabs.delete(t.targetId);
      }
    })();
    return tab.ready;
  }
  async #mark(session) {
    return (
      (await this.cdp.send("Network.getCookies", { urls: [MARK] }, session, 5000)).cookies.find((c) => c.name === "account")
        ?.value ?? null
    );
  }
  /** The marker carries a signature, so a page or a tool in one account cannot pretend to be another account. */
  #sign(ref) {
    return `${ref}|${createHmac("sha256", this.#secret).update(ref).digest("hex")}`;
  }
  #whose(mark) {
    const have = Buffer.from(String(mark ?? "")),
      [ref] = String(mark ?? "").split("|"),
      want = Buffer.from(this.#sign(ref));
    return want.length === have.length && timingSafeEqual(want, have) ? ref : null;
  }
  #setMark(session, value) {
    return this.cdp.send(
      "Network.setCookie",
      { name: "account", value, url: MARK, secure: true, httpOnly: true, expires: Date.now() / 1000 + 390 * 86400 },
      session,
    );
  }
  /** Which account does this tab belong to? Re-reads the marker. null = no account. */
  async refOf(id) {
    const t = this.tabs.get(id);
    if (!t) return null;
    if (!t.session) {
      await t.ready;
      return this.tabs.get(id)?.ref ?? null;
    }
    const m = await this.#mark(t.session).catch(() => null);
    if (this.#old && m && m !== OUTSIDE && !m.includes("|") && known(m)) {
      await this.#setMark(t.session, this.#sign(m));
      return (t.ref = m);
    }
    return (t.ref = this.#whose(m));
  }
  of(ref) {
    return [...this.tabs.values()].filter((t) => t.ref === ref);
  }

  async #sidebar() {
    const { targetId } = await this.cdp.send("Target.createTarget", { url: `chrome-extension://${B.EXT_ID}/start.html` });
    const { sessionId: s } = await this.cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const title = async () => (await this.cdp.send("Runtime.evaluate", { expression: "document.title" }, s)).result.value;
    try {
      // This tab is in no account: set the "outside" marker here.
      await this.#setMark(s, OUTSIDE);
      for (let i = 0; i < 40 && (await title()) !== "ready"; i++) await sleep(100);
      for (const type of ["mousePressed", "mouseReleased"])
        await this.cdp.send("Input.dispatchMouseEvent", { type, x: 60, y: 60, button: "left", clickCount: 1 }, s);
      for (let i = 0; i < 20 && (await title()) === "ready"; i++) await sleep(100);
      this.sidebar = await title();
    } finally {
      await this.cdp.send("Target.closeTarget", { targetId }).catch(() => {});
    }
  }
  /** Brave restores the tabs itself but forgets session cookies in containers. We put those back here. */
  async #bringBack() {
    await sleep(600);
    await Promise.all([...this.tabs.values()].map((t) => t.ready));
    for (const t of this.tabs.values()) if (t.ref && this.#restore.has(t.ref)) await this.#fill(t);
    for (const t of this.tabs.values()) if (t.filled) await this.cdp.send("Page.reload", {}, t.session).catch(() => {});
  }
  async #fill(t) {
    for (const c of this.#restore.get(t.ref) || []) {
      const host = c.domain.replace(/^\./, ""),
        own = c.domain.startsWith(".");
      await this.cdp
        .send(
          "Network.setCookie",
          {
            name: c.name,
            value: c.value,
            path: c.path,
            secure: c.secure,
            httpOnly: c.httpOnly,
            ...(c.sameSite ? { sameSite: c.sameSite } : {}),
            ...(c.partitionKey ? { partitionKey: c.partitionKey } : {}),
            url: `${c.secure ? "https" : "http"}://${host}${c.path}`,
            ...(own ? { domain: c.domain } : {}),
          },
          t.session,
        )
        .catch(() => {});
    }
    for (const x of this.of(t.ref)) x.filled = true;
    this.#restore.delete(t.ref);
    if (!this.#restore.size) fs.rmSync(SESSIONS, { force: true });
  }
  /** Keeps session cookies in memory; they only go to disk when Brave closes. */
  async snapshot(last = false) {
    if (!this.running || !this.cdp || (this.paused && !last)) return;
    const done = new Set();
    for (const t of [...this.tabs.values()]) {
      if (!t.session || done.has(t.ref)) continue;
      const ref = await this.refOf(t.id);
      if (!ref || done.has(ref) || this.#restore.has(ref)) continue;
      done.add(ref);
      const all = await this.cdp.send("Network.getAllCookies", {}, t.session).catch(() => null);
      if (all)
        this.#cookies.set(
          ref,
          all.cookies.filter((c) => c.session),
        );
    }
  }
  saveSessions() {
    const keep = [...this.#cookies].filter(([ref, c]) => c.length && known(ref));
    if (!keep.length) return fs.rmSync(SESSIONS, { force: true });
    fs.writeFileSync(SESSIONS, JSON.stringify(Object.fromEntries(keep)), { mode: 0o600 });
  }
  #gone() {
    this.#info = null;
    this.tabs.clear();
    this.saveSessions();
    this.onExit();
  }

  /** Runs code against the container settings. Brave has no API for this; it is the same handler its settings page uses. */
  async #containers(code) {
    const { targetId } = await this.cdp.send("Target.createTarget", { url: "brave://settings/braveContent", background: true });
    try {
      const { sessionId: s } = await this.cdp.send("Target.attachToTarget", { targetId, flatten: true });
      await this.#setMark(s, OUTSIDE); // again, in case the human cleared all cookies
      const find = `(()=>{const q=[document];while(q.length)for(const e of q.pop().querySelectorAll("*")){if(e.browserProxy?.handler?.addContainer||e.browserProxy_?.handler?.addContainer)return(e.browserProxy||e.browserProxy_).handler;if(e.shadowRoot)q.push(e.shadowRoot)}})()`;
      for (let i = 0; i < 50; i++) {
        const { result, exceptionDetails: x } = await this.cdp.send(
          "Runtime.evaluate",
          { expression: `(async()=>{const h=${find};if(!h)return"wait";${code}})()`, awaitPromise: true, returnByValue: true },
          s,
        );
        if (x) S.fail(`Brave refused the container: ${x.exception?.description || x.text}`);
        if (result.value !== "wait") return result.value;
        await sleep(150);
      }
      S.fail(
        "Cannot find Brave's container settings (after an update?). Create the container yourself in brave://settings/braveContent, named exactly like the account.",
      );
    } finally {
      await this.cdp.send("Target.closeTarget", { targetId }).catch(() => {});
    }
  }
  ensureContainer(a) {
    return this.#containers(
      `const n=${JSON.stringify(a.container)};const have=async()=>(await h.getContainers()).containers.filter(c=>c.name===n).length;if(await have()===0)await h.addContainer({id:"",name:n,icon:0,backgroundColor:{value:${0xff000000 + parseInt(a.color.slice(1), 16)}}});return await have()`,
    ).then((n) => {
      if (n !== 1)
        S.fail(`There are ${n} containers named ${a.container}; there must be exactly one. Check brave://settings/braveContent`);
    });
  }
  async dropContainer(a) {
    for (const t of this.of(a.ref)) await this.close(t.id);
    await this.#containers(
      `for(const c of (await h.getContainers()).containers.filter(c=>c.name===${JSON.stringify(a.container)}))await h.removeContainer(c.id);return true`,
    );
    this.#cookies.delete(a.ref);
    if (!this.#restore.delete(a.ref)) return;
    if (this.#restore.size) fs.writeFileSync(SESSIONS, JSON.stringify(Object.fromEntries(this.#restore)), { mode: 0o600 });
    else fs.rmSync(SESSIONS, { force: true });
  }

  /** Opens a tab in this account. One at a time, so we never pick up the wrong tab. */
  open(ref, url) {
    const run = this.#busy.then(() => this.#open(ref, url));
    this.#busy = run.catch(() => {});
    return run;
  }
  async #open(ref, url) {
    const a = S.account(ref);
    if (url && url !== "about:blank") {
      const why = S.outOfScope(a.program, url);
      if (why) S.fail(`Not opened: ${why}`);
    }
    await this.ready(a);
    const [near] = this.of(ref);
    const id = near ? await this.#beside(near) : await this.#fresh(a);
    const t = this.tabs.get(id);
    if ((await this.refOf(id)) !== ref) {
      await this.close(id);
      S.fail(`That tab did not end up in ${ref}, so it was closed.`);
    }
    if (this.#restore.has(ref)) await this.#fill(t);
    if (url && (url !== "about:blank" || !near)) {
      const n = await this.cdp.send("Page.navigate", { url }, t.session, 30000);
      if (n.errorText) S.fail(`${url}: ${n.errorText}`);
    }
    return id;
  }
  /** May this account be used right now? */
  async ready(a) {
    if (this.paused) S.fail("The agent is paused. Continue in the sidebar");
    await this.start();
    const proxy = S.proxyFor(a.program);
    if (!proxy) return;
    if (this.stale) S.fail("The proxy setting changed. Restart Brave with: hb restart");
    if (a.program.proxy && !(await B.reachable(proxy.host, proxy.port)))
      S.fail(`${a.program.name} must go through the proxy at ${proxy.address}, but that does not answer. Start the proxy first.`);
  }
  async #appears(ok, ms = 8000) {
    for (let i = 0; i < ms / 50; i++) {
      const t = [...this.tabs.values()].find(ok);
      if (t?.session) return t;
      await sleep(50);
    }
    return null;
  }
  /** First tab of an account: through the command line, on an empty page of our own. */
  async #fresh(a) {
    await this.ensureContainer(a);
    const n = randomBytes(8).toString("hex");
    B.openInContainer(a.container, `${this.#base.origin}/blank?n=${n}`);
    const t = await this.#appears((x) => x.url.endsWith(`/blank?n=${n}`));
    if (!t) S.fail(`Brave opened no tab for ${a.ref}`);
    // "Outside" always has its own marker. Anything else is this container: new, or with a damaged marker.
    if ((await this.#mark(t.session)) !== OUTSIDE) await this.#setMark(t.session, this.#sign(a.ref));
    return t.id;
  }
  /** Next tab: opened from an existing tab of the same account, so it stays in the container. */
  async #beside(near) {
    const blank = `about:blank#${randomBytes(8).toString("hex")}`, // so we never pick up someone else's empty tab
      front = await this.#visible();
    const { frameTree } = await this.cdp.send("Page.getFrameTree", {}, near.session);
    const { executionContextId: contextId } = await this.cdp.send(
      "Page.createIsolatedWorld",
      { frameId: frameTree.frame.id },
      near.session,
    );
    await this.cdp.send(
      "Runtime.evaluate",
      { expression: `void window.open(${JSON.stringify(blank)},"_blank","noopener")`, userGesture: true, contextId },
      near.session,
    );
    const t = await this.#appears((x) => x.url === blank);
    if (!t) S.fail("Brave opened no new tab");
    if (front) await this.focus(front).catch(() => {});
    return t.id;
  }
  async #visible() {
    for (const t of this.tabs.values())
      if (
        t.session &&
        (await this.cdp.send("Runtime.evaluate", { expression: "document.visibilityState" }, t.session, 1500).catch(() => null))
          ?.result.value === "visible"
      )
        return t.id;
    return null;
  }
  // Focus and close use Brave's own HTTP address: that also works while paused, without reading anything.
  async #http(action, id) {
    const r = await fetch(`http://127.0.0.1:${this.#info.port}/json/${action}/${encodeURIComponent(id)}`);
    if (!r.ok) S.fail("That tab no longer exists");
  }
  focus(id) {
    return this.#http("activate", id);
  }
  async close(id) {
    await this.#http("close", id).catch((e) => {
      if (!(e instanceof S.HbError)) throw e;
    });
    this.tabs.delete(id);
  } // already gone is fine too

  /** Pause: every connection to the browser closes and the service refuses everything until the human continues. */
  async pause(login = null) {
    if (!this.paused) {
      this.login = login;
      this.paused = true; // first: from here on nobody gets in
      this.epoch++;
      const c = this.cdp;
      this.#pausing = this.snapshot(true)
        .catch(() => {})
        .then(() => {
          this.cdp = null;
          c?.close();
        });
    }
    return this.#pausing; // everyone who asks waits until the connection is really closed
  }
  resume() {
    return (this.#resuming ??= this.#resume().finally(() => {
      this.#resuming = null;
    }));
  }
  async #resume() {
    if (!this.paused) return;
    await this.#pausing;
    this.check(); // Brave may have been closed in the meantime
    if (this.running) await this.#connect();
    if (this.login) S.update(this.login, { ready: true });
    this.login = null;
    this.paused = false; // last: only when the connection is back
    await this.snapshot();
  }
  async quit() {
    if (!this.running) return false;
    await this.snapshot();
    const { pid } = this.#info;
    await this.cdp.send("Browser.close").catch(() => {});
    for (let i = 0; i < 100 && B.isAlive(pid); i++) await sleep(100);
    return true;
  }
  /** While paused there is no connection; check whether Brave still runs. */
  check() {
    if (this.running && this.paused && !B.isAlive(this.#info.pid)) {
      this.paused = false;
      this.login = null;
      this.#gone();
    }
  }
}
function known(ref) {
  try {
    S.account(ref);
    return true;
  } catch {
    return false;
  }
}
