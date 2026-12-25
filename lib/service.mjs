// The service: the only one connected to Brave; it serves the sidebar, hb and other tools. Runs on 127.0.0.1 while Brave
// is open. Websites inside Brave cannot use it: every request needs a secret key, the Host is fixed, and of all pages only
// our own sidebar is let in.
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocketServer } from "ws";
import * as B from "./brave.mjs";
import { Engine } from "./engine.mjs";
import { gate } from "./gate.mjs";
import * as S from "./store.mjs";

const INFO = path.join(S.HOME, "service.json");
export const info = () => {
  try {
    return JSON.parse(fs.readFileSync(INFO, "utf8"));
  } catch {
    return null;
  }
};
const call = (i, name, body = {}, ms = 60000) =>
  fetch(`http://127.0.0.1:${i.port}/api/${name}`, {
    method: "POST",
    headers: { "x-hb-key": i.key, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(ms),
  });
const alive = async (i) =>
  !!i &&
  (await call(i, "ping", {}, 1500).then(
    (r) => r.ok,
    () => false,
  ));

/** Asks the service something and starts it if needed. With start = false: null if it does not run. */
export async function ask(name, body, { start = true } = {}) {
  let i = info();
  if (!(await alive(i))) {
    if (!start) return null;
    fs.mkdirSync(S.HOME, { recursive: true, mode: 0o700 });
    fs.rmSync(INFO, { force: true });
    const out = fs.openSync(path.join(S.HOME, "service.log"), "w", 0o600);
    try {
      spawn(process.execPath, [import.meta.filename, "--serve"], {
        detached: true,
        stdio: ["ignore", out, out],
        env: process.env,
        windowsHide: true,
      }).unref();
    } finally {
      fs.closeSync(out);
    }
    for (let n = 0; n < 60 && !(await alive((i = info()))); n++) await B.sleep(100);
    if (!(await alive(i))) S.fail(`The service did not start. See ${path.join(S.HOME, "service.log")}`);
  }
  const r = await call(i, name, body),
    d = await r.json();
  if (!r.ok) S.fail(d.error || "Something went wrong in the service");
  return d;
}
/** Address through which a CDP tool only sees this account. */
export async function endpoint(ref) {
  await ask("ready", { ref });
  const i = info();
  return `ws://127.0.0.1:${i.port}/cdp/${ref}?key=${i.key}`;
}

export function serve() {
  const key = randomBytes(24).toString("hex");
  let engine,
    port,
    used = Date.now();
  const gates = new Set(),
    last = new Map();
  const same = (v) => {
    const a = Buffer.from(String(v || "")),
      b = Buffer.from(key);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const cut = () => {
    for (const end of gates) end();
    gates.clear();
  };
  const ref = (b) => S.account(b.ref).ref,
    front = async (r) => {
      const t = engine.of(r).at(-1);
      if (!t) return false;
      await engine.focus(t.id);
      return true;
    };
  const free = () => {
    if (engine.paused) S.fail("The agent is paused. Continue in the sidebar");
  };

  const api = {
    ping: () => ({}),
    async state() {
      const reg = S.load(),
        now = Date.now();
      engine.check();
      return {
        running: engine.running,
        paused: engine.paused,
        login: engine.login,
        epoch: engine.epoch,
        stale: engine.stale,
        proxy: S.setting("proxy", reg)?.address || null,
        tabs: Object.fromEntries([...engine.tabs.values()].map((t) => [t.id, t.ref])),
        programs: S.programNames(reg).map((n) => {
          const p = S.program(n, reg);
          return {
            name: n,
            domains: p.domains,
            proxied: !!p.proxy,
            accounts: Object.entries(p.accounts).map(([label, a]) => {
              const r = `${n}/${label}`,
                t = engine.of(r);
              return {
                ref: r,
                label,
                role: a.role,
                alias: a.alias,
                color: a.color,
                ready: !!a.ready,
                tabs: t.length,
                url: t.length ? S.redact(t.at(-1).url) : null,
                busy: !engine.paused && now - (last.get(r) || 0) < 4000,
              };
            }),
          };
        }),
      };
    },
    start: async () => {
      await engine.start();
      return { sidebar: engine.sidebar };
    },
    ready: async (b) => {
      await engine.ready(S.account(b.ref));
      return {};
    },
    open: async (b) => {
      const r = ref(b);
      await engine.open(r, b.url || S.account(r).program.url || S.fail(`${r} has no start URL. Give one.`));
      return {};
    },
    // Click in the sidebar or hb front: show this account's tab, or open one.
    show: async (b) => {
      const r = ref(b);
      if (!(await front(r))) {
        await api.open({ ref: r });
        await front(r);
      }
      return {};
    },
    // Login: first the tab, then everything closes. Only the human ends this, with "Done logging in".
    login: async (b) => {
      const r = ref(b);
      if (engine.paused && engine.login !== r) S.fail("Finish the other login or the pause first");
      if (!engine.paused) {
        if (b.url || !engine.of(r).length) await api.open({ ref: r, url: b.url });
        await front(r);
        await engine.pause(r);
        cut();
      } else await front(r);
      return {};
    },
    pause: async () => {
      if (!engine.paused) {
        await engine.pause();
        cut();
      }
      return {};
    },
    resume: async () => {
      await engine.resume();
      return {};
    },
    create: async (b) => {
      const p = S.program(S.slug(b.program, "Programma")),
        next =
          "abcdefghijklmnopqrstuvwxyz".split("").find((l) => !Object.hasOwn(p.accounts, l)) || S.fail("No more than 26 accounts");
      S.create(p.name, [next]);
      return { ref: `${p.name}/${next}` };
    },
    close: async (b) => {
      free();
      const t = engine.of(ref(b));
      for (const x of t) await engine.close(x.id);
      return { closed: t.length };
    },
    remove: async (b) => {
      free();
      const a = S.account(b.ref);
      await engine.start();
      await engine.dropContainer(a);
      S.remove(a.ref);
      return {};
    },
    restart: async () => {
      free();
      cut();
      restarting = true;
      try {
        await engine.quit();
        await B.sleep(400);
        engine = make();
        await engine.start();
      } finally {
        restarting = false;
      }
      return {};
    },
    quit: async () => {
      free();
      cut();
      leaving = true;
      const was = await engine.quit();
      leave();
      return { was };
    },
  };
  const PANEL = new Set(["state", "show", "login", "pause", "resume", "create"]); // the sidebar can do no more than this

  // Once stopping, accept nothing: otherwise the next start reaches a service that is about to vanish and Brave stays open without control.
  const leave = () => {
    srv.close();
    setTimeout(() => process.exit(0), 200);
  };
  let restarting = false,
    leaving = false;
  const make = () =>
    new Engine({ origin: `http://127.0.0.1:${port}`, config: { port, key } }, () => {
      cut();
      if (!restarting && !leaving) leave();
    });
  const srv = http.createServer(async (q, r) => {
    const from = q.headers.origin,
      panel = from === `chrome-extension://${B.EXT_ID}`;
    const reply = (code, body, type = "application/json") => {
      r.writeHead(code, {
        "content-type": `${type}; charset=utf-8`,
        "cache-control": "no-store",
        connection: "close",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
        ...(panel ? { "access-control-allow-origin": from, "access-control-allow-headers": "x-hb-key,content-type" } : {}),
      });
      r.end(body);
    };
    try {
      if (q.headers.host !== `127.0.0.1:${port}`) return reply(403, "{}");
      const u = new URL(q.url, `http://127.0.0.1:${port}`);
      if (q.method === "GET" && u.pathname === "/blank")
        return reply(200, "<!doctype html><title>One moment</title>", "text/html");
      if (from && !panel) return reply(403, "{}");
      if (q.method === "OPTIONS" && panel) return reply(204, "");
      const name = u.pathname.slice(5);
      if (q.method !== "POST" || !u.pathname.startsWith("/api/") || !Object.hasOwn(api, name)) return reply(404, "{}");
      if (leaving) return reply(503, JSON.stringify({ error: "Brave is closing. Try again in a moment." }));
      if (!same(q.headers["x-hb-key"]) || (panel && !PANEL.has(name))) return reply(403, "{}");
      let raw = "";
      for await (const d of q) {
        raw += d;
        if (raw.length > 100_000) return reply(413, "{}");
      }
      if (name !== "ping") used = Date.now();
      reply(200, JSON.stringify((await api[name](JSON.parse(raw || "{}"))) ?? {}));
    } catch (e) {
      reply(400, JSON.stringify({ error: e.message }));
      if (!(e instanceof S.HbError)) console.error(e);
    }
  });
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 512e6 });
  srv.on("upgrade", async (q, sock, head) => {
    const no = (why) => {
      sock.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\n${why}`);
    };
    try {
      const u = new URL(q.url, "http://x"),
        m = /^\/cdp\/([a-z0-9-]+\/[a-z0-9-]+)$/.exec(u.pathname);
      // Browsers always send an Origin, tools do not: no web page gets in here.
      if (q.headers.origin || q.headers.host !== `127.0.0.1:${port}` || !m || !same(u.searchParams.get("key")))
        return no("no access");
      const a = S.account(m[1]);
      await engine.ready(a);
      wss.handleUpgrade(q, sock, head, (ws) => {
        if (engine.paused) return ws.close();
        const end = gate(ws, engine, a.ref, () => last.set(a.ref, Date.now()));
        gates.add(end);
        ws.on("close", () => gates.delete(end));
      });
    } catch (e) {
      no(e.message);
    }
  });
  srv.listen(0, "127.0.0.1", () => {
    port = srv.address().port;
    engine = make();
    fs.writeFileSync(INFO, JSON.stringify({ port, key, pid: process.pid }), { mode: 0o600 });
  });
  setInterval(() => {
    engine?.check();
    engine?.snapshot().catch(() => {});
  }, 15_000).unref();
  setInterval(() => {
    if (!engine.running && Date.now() - used > 60_000) process.exit(0);
  }, 20_000).unref();
  process.on("exit", () => {
    if (engine?.running) engine.saveSessions();
    if (info()?.pid === process.pid) fs.rmSync(INFO, { force: true });
  });
  for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => process.exit(0));
}
if (process.argv[2] === "--serve" && process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) serve();
