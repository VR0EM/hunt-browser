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
import { noteWindow, openWindow } from "./client.mjs";
import * as S from "./store.mjs";

export const MARK_HOST = "hunt-browser.invalid";
const MARK = `https://${MARK_HOST}/`,
  OUTSIDE = "-";
const SECRET = path.join(S.HOME, "marker.key");
const SESSIONS = path.join(S.HOME, "sessions.json");
const web = (u) => /^(https?:|about:blank)/.test(u);
/** Settings, extensions, developer tools and files: never part of an account. */
export const INTERNAL =
  /^(blob:|filesystem:)?(chrome|brave|chrome-extension|chrome-untrusted|chrome-search|devtools|file|view-source):/i;
export const internal = (u) => INTERNAL.test(u);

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
  #reconnecting;
  #taken = false; // this window was opened by an earlier service
  #refresh = false; // ... with an older sidebar
  #quitting = false;
  #resuming;
  #pauses = 0; // how often someone paused; whoever continues checks that nobody paused in the meantime
  #secret;
  #old = false; // markers from before they were signed; accepted once, while starting
  #up = false;
  #leavers = new Set();
  #helpers = new Map(); // targetId -> the client that opened it
  #opening = new Set(); // helper tabs on their way
  #leaving = new Map(); // tabs on the way to an internal page -> timer; their old address says nothing any more
  /** base: origin and config for the sidebar, and the service's own port and key. onDrop: existing connections became invalid. */
  constructor(base, onExit, onDrop = () => {}) {
    this.#base = base;
    this.onExit = onExit;
    this.onDrop = onDrop;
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
    if (this.running || this.takeOver()) {
      await this.#reconnecting;
      if (!this.running) S.fail("Brave was just closed. Try again");
      return;
    }
    const { paused } = this; // the human paused while Brave was closed
    this.#info = await B.launch(this.#base.config);
    this.#note();
    try {
      await this.#connect();
      await this.#sidebar();
      await this.#bringBack();
      if (this.#old) {
        fs.writeFileSync(SECRET, this.#secret, { mode: 0o600 });
        setTimeout(() => (this.#old = false), 15_000).unref(); // Brave can be slow to restore the other tabs
      }
      this.#up = true;
      if (paused && this.paused) this.cdp.close();
    } catch (e) {
      this.#info = null;
      this.takeOver(); // if Brave did open, keep control of it
      throw e;
    }
  }
  /** Is the window of an earlier service still open? Then continue with it, paused if it was paused. */
  takeOver() {
    const w = openWindow(),
      { port, key } = this.#base.service;
    if (!w || this.#old || w.service.port !== port || w.service.key !== key || B.pid() !== w.brave.pid) return false;
    this.#info = w.brave;
    this.#taken = true;
    this.#refresh = B.installSidebar(this.#base.config);
    this.sidebar = "open";
    this.paused = w.paused;
    this.login = w.login;
    if (!this.paused) this.#dropped();
    return true;
  }
  #note() {
    noteWindow({ brave: this.#info, service: this.#base.service, paused: this.paused, login: this.login });
  }
  /** Losing the connection does not mean Brave is gone: on macOS and Windows it drops every connection when the computer sleeps. */
  #dropped() {
    this.#reconnecting ??= this.#reconnect().finally(() => {
      this.#reconnecting = null;
    });
  }
  async #reconnect() {
    const mine = this.#info;
    this.tabs.clear();
    this.epoch++;
    this.onDrop();
    for (let wait = 50; ; wait = Math.min(wait * 2, 1000)) {
      if (this.paused || this.#info !== mine) return; // pausing closes what is left; continuing connects again
      if (!B.isAlive(mine.pid)) return this.#gone();
      const ok = await this.#connect().then(
        () => true,
        () => false,
      );
      if (this.paused || (ok && !this.cdp.closed)) return;
      await sleep(wait);
    }
  }
  /** Waits, but not forever, until a lost connection is back. Returns whether that worked. */
  async back(ms = 5000) {
    await Promise.race([this.#reconnecting, sleep(ms)]);
    return !this.#reconnecting;
  }
  async #connect() {
    const c = await Cdp.connect(this.#info.ws);
    try {
      await this.#use(c);
    } catch (e) {
      c.close();
      throw e;
    }
  }
  async #use(c) {
    this.cdp = c;
    this.tabs.clear();
    this.epoch++;
    c.on((e) => {
      if (this.cdp === c) this.#event(e);
    });
    c.onclose(() => {
      if (this.cdp !== c || this.paused) return;
      this.#quitting ? this.#gone() : this.#dropped();
    });
    await c.send("Target.setDiscoverTargets", { discover: true });
    await Promise.all((await c.send("Target.getTargets")).targetInfos.map((t) => this.#seen(t)));
    if (!this.#taken) return;
    // Saved session cookies are only for accounts without a tab: what an open tab has is newer.
    for (const t of this.tabs.values()) this.#restore.delete(t.ref);
    this.#saveRestore();
    if (this.#refresh) await this.#reloadSidebar().catch(() => {});
    this.#taken = this.#refresh = false;
    this.#up = true;
    await this.snapshot();
  }
  /** After an update: load the new sidebar in the window that was already open. */
  async #reloadSidebar() {
    const { targetInfos } = await this.cdp.send("Target.getTargets");
    for (const { targetId } of targetInfos.filter((t) => t.url === `chrome-extension://${B.EXT_ID}/side.html`)) {
      const { sessionId } = await this.cdp.send("Target.attachToTarget", { targetId, flatten: true });
      await this.cdp.send("Page.reload", {}, sessionId);
      await this.cdp.send("Target.detachFromTarget", { sessionId });
    }
  }
  #event({ method, params: p, sessionId }) {
    // The human (or the page's history) is on the way to a settings page, an extension or a file: cut everyone off before it opens.
    if (method === "Page.frameStartedNavigating" && internal(p.url) && this.tabs.get(p.frameId)?.session === sessionId)
      return this.leaving(p.frameId);
    if (method === "Target.targetInfoChanged" && internal(p.targetInfo.url)) {
      this.#arrived(p.targetInfo.targetId);
      return this.#left(p.targetInfo.targetId);
    }
    if (method === "Target.targetCreated" || method === "Target.targetInfoChanged") this.#seen(p.targetInfo).catch(() => {});
    if (method === "Target.targetDestroyed") {
      this.#arrived(p.targetId);
      this.tabs.delete(p.targetId);
      this.#helpers.delete(p.targetId);
    }
  }
  /** This tab is on the way to an internal page: until it is there, or did not go after all, it belongs to nobody. */
  leaving(id) {
    if (!this.tabs.has(id)) return;
    this.#arrived(id);
    const look = () => {
      this.#leaving.delete(id);
      this.#look(id).catch(() => {});
    };
    this.#leaving.set(id, setTimeout(look, 3000).unref()); // it may not have opened after all
    this.#left(id);
  }
  #arrived(id) {
    clearTimeout(this.#leaving.get(id));
    this.#leaving.delete(id);
  }
  async #look(id) {
    const info = await this.cdp.send("Target.getTargetInfo", { targetId: id }).catch(() => null);
    if (info) await this.#seen(info.targetInfo);
  }
  /** The human went to a settings page or an extension in this tab. */
  #left(id) {
    const t = this.tabs.get(id);
    this.tabs.delete(id);
    if (t?.session) this.cdp.send("Target.detachFromTarget", { sessionId: t.session }).catch(() => {});
    for (const f of this.#leavers) f(id);
  }
  async #seen(t) {
    if (t.type !== "page" || !web(t.url) || this.#leaving.has(t.targetId)) return;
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
        this.cdp.send("Page.enable", {}, tab.session).catch(() => {}); // not waiting: a tab that is not loaded yet cannot answer
        await this.#whoHas(tab);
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
    await t.ready;
    const ref = await this.#whoHas(t);
    return this.tabs.get(id) === t ? ref : null; // it may have gone to a settings page while we were asking
  }
  async #whoHas(t) {
    const m = await this.#mark(t.session).catch(() => null);
    if (this.#old && m && m !== OUTSIDE && !m.includes("|") && known(m)) {
      await this.#setMark(t.session, this.#sign(m));
      return (t.ref = m);
    }
    return (t.ref = this.#whose(m));
  }
  /** The tabs of this account. The helper tabs, that hb sends its requests from, only with `all`. */
  of(ref, all = false) {
    return [...this.tabs.values()].filter((t) => t.ref === ref && (all || !this.#helpers.has(t.id)));
  }
  /**
   * May this client know about this tab? A helper tab is only for the client that opened it: Playwright would take it for the app.
   * While one is being opened we cannot tell yet which tab it is, so then we wait.
   */
  async mayShow(id, client) {
    await Promise.all(this.#opening);
    return (this.#helpers.get(id) ?? client) === client;
  }
  /** This client is gone, so its helper tabs are of no use any more. */
  async dropHelpers(client) {
    await Promise.all(this.#opening);
    for (const [id, of] of this.#helpers) if (of === client) await this.close(id).catch(() => {});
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
    for (const x of this.of(t.ref, true)) x.filled = true;
    this.#restore.delete(t.ref);
    this.#saveRestore();
  }
  /** While Brave is open, only the cookies of accounts that were not opened yet stay on disk. */
  #saveRestore() {
    if (this.#restore.size) S.writeSafely(SESSIONS, JSON.stringify(Object.fromEntries(this.#restore)));
    else fs.rmSync(SESSIONS, { force: true });
  }
  /** Keeps session cookies in memory; they only go to disk when Brave closes. */
  async snapshot(last = false) {
    if (!this.running || !this.cdp || this.cdp.closed || (this.paused && !last)) return;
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
    S.writeSafely(SESSIONS, JSON.stringify(Object.fromEntries(keep)));
  }
  #gone() {
    this.#info = null;
    this.tabs.clear();
    noteWindow(null);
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
    for (const t of this.of(a.ref, true)) await this.close(t.id);
    await this.#containers(
      `for(const c of (await h.getContainers()).containers.filter(c=>c.name===${JSON.stringify(a.container)}))await h.removeContainer(c.id);return true`,
    );
    this.#cookies.delete(a.ref);
    if (this.#restore.delete(a.ref)) this.#saveRestore();
  }

  /** Opens a tab in this account. One at a time, so we never pick up the wrong tab. With `helper` (a client) only that client sees it. */
  open(ref, url, helper) {
    const run = this.#busy.then(async () => {
      const id = await this.#open(ref, url);
      if (helper) this.#helpers.set(id, helper);
      return id;
    });
    const over = (this.#busy = run.catch(() => {}));
    if (helper) {
      this.#opening.add(over);
      over.then(() => this.#opening.delete(over));
    }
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
    if (this.paused) S.fail("The agent is paused. Continue in the sidebar"); // while we were starting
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
  /**
   * Next tab: opened from an existing tab of the same account, so it stays in the container.
   * A Ctrl or Cmd click opens it in the background, so the tab the human is looking at stays in front. Brave only accepts that from
   * our own isolated world, and the page does not notice: the link is never part of it.
   */
  async #beside(near) {
    const blank = `about:blank#${randomBytes(8).toString("hex")}`, // so we never pick up someone else's empty tab
      key = process.platform === "darwin" ? "metaKey" : "ctrlKey";
    const { frameTree } = await this.cdp.send("Page.getFrameTree", {}, near.session);
    const { executionContextId: contextId } = await this.cdp.send(
      "Page.createIsolatedWorld",
      { frameId: frameTree.frame.id },
      near.session,
    );
    await this.cdp.send(
      "Runtime.evaluate",
      {
        expression: `void Object.assign(document.createElement("a"),{href:${JSON.stringify(blank)},target:"_blank",rel:"noopener"}).dispatchEvent(new MouseEvent("click",{cancelable:true,${key}:true}))`,
        userGesture: true,
        contextId,
      },
      near.session,
    );
    const t = await this.#appears((x) => x.url === blank);
    if (!t) S.fail("Brave opened no new tab");
    return t.id;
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
    this.#helpers.delete(id);
  } // already gone is fine too

  /**
   * Pause: every connection to the browser closes and the service refuses everything until the human continues.
   * A pause always wins: also from a start, a reconnect or a "continue" that is still busy.
   */
  pause(login = null) {
    if (this.paused && !this.#resuming) return Promise.allSettled([this.#pausing, this.#starting]); // starting ends without a connection
    this.#pauses++;
    this.login = login;
    this.paused = true; // first: from here on nobody gets in
    this.epoch++;
    if (this.running) this.#note();
    const busy = [this.#starting, this.#resuming, this.#reconnecting];
    return (this.#pausing = (async () => {
      await Promise.allSettled(busy);
      await this.snapshot(true).catch(() => {});
      this.cdp?.close();
    })()); // everyone who asks waits until the connection is really closed
  }
  resume() {
    return (this.#resuming ??= this.#resume().finally(() => {
      this.#resuming = null;
    }));
  }
  async #resume() {
    if (!this.paused) return;
    const { login } = this,
      before = this.#pauses;
    await Promise.allSettled([this.#pausing, this.#starting]);
    this.check(); // Brave may have been closed in the meantime
    if (this.running) await this.#connect();
    if (login) S.update(login, { ready: true });
    if (before !== this.#pauses) return; // someone paused again while we were connecting; that pause closes the connection
    this.login = null;
    this.paused = false; // last: only when the connection is back
    if (this.running) this.#note();
    await this.snapshot();
  }
  async quit() {
    if (!this.running) return false;
    await this.snapshot();
    const { pid } = this.#info;
    this.#quitting = true;
    await this.cdp?.send("Browser.close").catch(() => {});
    for (let i = 0; i < 150 && B.isAlive(pid); i++) await sleep(100);
    if (!B.isAlive(pid)) return true;
    this.#quitting = false;
    S.fail("Brave does not close. Quit it yourself");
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
