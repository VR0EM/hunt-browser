// The service: the only one connected to Brave; it serves the sidebar, hb and other tools. Runs on 127.0.0.1 while Brave
// is open. Websites inside Brave cannot use it: every request needs a secret key, the Host is fixed, and of all pages only
// our own sidebar is let in.
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocketServer } from "ws";
import { note, recent } from "./activity.mjs";
import * as B from "./brave.mjs";
import { sleep } from "./cdp.mjs";
import { accountKey, INFO, info, openWindow } from "./client.mjs";
import { Engine } from "./engine.mjs";
import { gate } from "./gate.mjs";
import { findings, loadRun } from "./runs.mjs";
import * as S from "./store.mjs";

export function serve() {
  // Is a window still open, but its service gone? Then use the same port and key, so its sidebar keeps working.
  const newKey = () => randomBytes(24).toString("hex");
  let { port: was, key } = openWindow()?.service ?? { port: 0, key: newKey() };
  let engine,
    port,
    used = Date.now();
  let working = 0; // questions we are still answering
  const idle = (ms) => !engine?.running && !working && Date.now() - used > ms;
  const gates = new Set(),
    last = new Map();
  const same = (v, want = key) => {
    const a = Buffer.from(String(v || "")),
      b = Buffer.from(want);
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
  const pause = async (login) => {
    const closing = engine.pause(login);
    cut();
    await closing;
  };
  const free = () => {
    if (engine.paused) S.fail("The agent is paused. Continue in the sidebar");
  };
  // The sidebar has its own key, which opens nothing but the sidebar's commands. It never sends that key, only a signature: when we
  // are gone, another program could be listening on our port.
  const panelKey = () => accountKey(key, "sidebar"),
    nonce = randomBytes(16).toString("hex"),
    sign = (text) => accountKey(panelKey(), text);

  const api = {
    ping: () => ({}), // answered below, also while closing
    async state(b) {
      const reg = S.load(),
        now = Date.now();
      engine.check();
      return {
        ...(b.activity ? { activity: recent({ program: typeof b.activity === "string" ? b.activity : undefined }) } : {}), // for the sidebar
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
    // What a run found, for the sidebar.
    found: async (b) => {
      const [name, n] = String(b.run).split("/");
      return findings(loadRun(S.program(S.slug(name, "Program")).name, n));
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
      await engine.open(r, b.url || S.account(r).program.url || "about:blank");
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
        await pause(r);
      } else await front(r);
      return {};
    },
    pause: async () => {
      await pause();
      return {};
    },
    resume: async () => {
      await engine.resume();
      return {};
    },
    create: async (b) => {
      free();
      const p = S.program(S.slug(b.program, "Program")),
        next =
          "abcdefghijklmnopqrstuvwxyz".split("").find((l) => !Object.hasOwn(p.accounts, l)) || S.fail("No more than 26 accounts");
      S.create(p.name, [next]);
      return { ref: `${p.name}/${next}` };
    },
    close: async (b) => {
      free();
      const t = engine.of(ref(b), true);
      if (t.length) await engine.snapshot(); // keep the login, also when the tab was only just opened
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
      restarting = true;
      cut();
      try {
        await engine.quit();
        await sleep(400);
        engine = make();
        await engine.start();
      } finally {
        restarting = false;
      }
      return {};
    },
    quit: async () => {
      free();
      leaving = true;
      cut();
      try {
        const was = await engine.quit();
        leave();
        return { was };
      } catch (e) {
        leaving = false;
        throw e;
      }
    },
  };
  const PANEL = new Set(["state", "show", "login", "pause", "resume", "create", "found"]); // the sidebar can do no more than this

  /** What the human clicks in the sidebar belongs in the story too. */
  const byHuman = (name, body, login) => {
    const say = (text, account) => note({ by: "you", account, text });
    if (name === "pause") say("Paused the agent");
    if (name === "resume") login ? say("Done logging in", login) : say("Let the agent continue");
    if (name === "login") say("Started logging in", body.ref);
  };

  // Once stopping, accept nothing: otherwise the next start reaches a service that is about to vanish and Brave stays open without control.
  const leave = () => {
    leaving = true;
    srv.close();
    setTimeout(() => process.exit(0), 200);
  };
  let restarting = false,
    leaving = false;
  const make = () =>
    new Engine(
      { origin: `http://127.0.0.1:${port}`, config: { port, key: panelKey() }, service: { port, key } },
      () => {
        cut();
        if (!restarting && !leaving) leave();
      },
      cut,
    );
  const srv = http.createServer(async (q, r) => {
    let asked = null; // the signature of a question from the sidebar; our answer is signed too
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
        ...(asked ? { "x-hb-proof": sign(`answer ${asked} ${body}`), "access-control-expose-headers": "x-hb-proof" } : {}),
        ...(panel ? { "access-control-allow-origin": from, "access-control-allow-headers": "x-hb-sign,content-type" } : {}),
      });
      r.end(body);
    };
    working++;
    try {
      if (q.headers.host !== `127.0.0.1:${port}`) return reply(403, "{}");
      const u = new URL(q.url, `http://127.0.0.1:${port}`);
      if (q.method === "GET" && u.pathname === "/blank")
        return reply(200, "<!doctype html><title>One moment</title>", "text/html");
      if (from && !panel) return reply(403, "{}");
      if (q.method === "OPTIONS" && panel) return reply(204, "");
      // The sidebar first asks who we are. Only the real service can give this proof.
      const c = u.searchParams.get("c");
      if (q.method === "POST" && u.pathname === "/hello" && panel && /^[\w-]{8,64}$/.test(c))
        return reply(200, JSON.stringify({ nonce, proof: sign(`service ${c} ${nonce}`) }));
      const name = u.pathname.slice(5);
      if (q.method !== "POST" || !u.pathname.startsWith("/api/") || !Object.hasOwn(api, name)) return reply(404, "{}");
      if (panel ? !PANEL.has(name) : !same(q.headers["x-hb-key"])) return reply(403, "{}");
      let raw = "";
      for await (const d of q) {
        raw += d;
        if (raw.length > 100_000) return reply(413, "{}");
      }
      if (panel) {
        if (!same(q.headers["x-hb-sign"], sign(`${nonce} ${name} ${raw}`))) return reply(403, "{}");
        asked = q.headers["x-hb-sign"];
      }
      if (name === "resume" && !panel) return reply(403, JSON.stringify({ error: "Only a human can continue, in the sidebar" }));
      if (name === "ping") return reply(200, "{}");
      used = Date.now();
      const later = (error) => reply(503, JSON.stringify({ error }));
      engine.check(); // a human may have closed Brave during a pause
      if (leaving || restarting) return later("Brave is closing or restarting. Try again in a moment.");
      // Pausing never waits, and showing how things are always works.
      if (name !== "pause" && !(panel && name === "state") && !(await engine.back()) && name !== "state")
        return later("The connection to Brave is not back yet. Try again in a moment.");
      if (leaving || restarting) return later("Brave is closing or restarting. Try again in a moment.");
      const body = JSON.parse(raw || "{}"),
        login = engine.login,
        answer = (await api[name](body)) ?? {};
      if (panel) byHuman(name, body, login);
      reply(200, JSON.stringify(answer));
    } catch (e) {
      reply(400, JSON.stringify({ error: e.message }));
      if (!(e instanceof S.HbError)) console.error(e);
    } finally {
      working--;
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
      if (
        q.headers.origin ||
        q.headers.host !== `127.0.0.1:${port}` ||
        !m ||
        !same(u.searchParams.get("key"), accountKey(key, m[1]))
      )
        return no("no access");
      if (leaving || restarting) return no("Brave is closing or restarting. Try again in a moment.");
      const a = S.account(m[1]);
      if (!(await engine.back())) return no("The connection to Brave is not back yet. Try again in a moment.");
      await engine.ready(a);
      wss.handleUpgrade(q, sock, head, (ws) => {
        if (engine.paused || leaving || restarting || !engine.wsUrl) return ws.close();
        const end = gate(ws, engine, a.ref, () => last.set(a.ref, Date.now()));
        gates.add(end);
        ws.on("close", () => gates.delete(end));
      });
    } catch (e) {
      no(e.message);
    }
  });
  let tries = 0;
  srv.on("error", (e) => {
    if (!was || !["EADDRINUSE", "EACCES"].includes(e.code)) throw e;
    // Windows can need a moment to free the port of the service that was here before.
    if (++tries <= 15) return setTimeout(() => srv.listen(was, "127.0.0.1"), 100);
    console.error(`Port ${was} is taken, so the open window cannot be taken over`);
    was = 0;
    key = newKey();
    // Only here to say so; leave soon, so the next command can try again.
    setInterval(() => {
      if (idle(2000)) process.exit(0);
    }, 500).unref();
    srv.listen(0, "127.0.0.1");
  });
  srv.listen(was, "127.0.0.1");
  srv.once("listening", () => {
    port = srv.address().port;
    engine = make();
    engine.takeOver();
    S.writeSafely(INFO, JSON.stringify({ port, key, pid: process.pid }));
  });
  setInterval(() => {
    engine?.check();
    engine?.snapshot().catch(() => {});
  }, 15_000).unref();
  setInterval(() => {
    if (idle(60_000)) process.exit(0);
  }, 20_000).unref();
  process.on("exit", () => {
    if (engine?.running) engine.saveSessions();
    if (info()?.pid === process.pid) fs.rmSync(INFO, { force: true });
  });
  for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => process.exit(0));
}
if (process.argv[2] === "--serve" && process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) serve();
