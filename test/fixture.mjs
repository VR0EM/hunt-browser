// Fake app for the tests and the demo: alice (1), bob (2) and carol (3).
// invoices leaks, notes is closed, bearer wants a token from the page's memory, /away redirects to another host.
// Project 1 belongs to alice and has streams. With leaky = true an open stream survives losing access: the bug to find.
// `seen` records what the server really gets.
import http from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";

// Nobody is there to click the macOS keychain question on a build server.
export const CI_ARGS = process.env.CI && process.platform === "darwin" ? ["--use-mock-keychain"] : [];
export async function start({ port = 0, leaky = true } = {}) {
  const users = { alice: 1, bob: 2, carol: 3 },
    byLetter = { a: "alice", b: "bob", c: "carol" };
  const sess = {},
    seen = [],
    outside = [],
    streams = new Set();
  const project = { text: "start", members: new Set(["alice", "bob", "carol"]) };
  const app = { leaky, project, seen, outside, sess, dropOnWrite: false };
  const other = http.createServer((q, r) => {
    outside.push(q.url);
    r.setHeader("access-control-allow-origin", "*");
    r.end("outside");
  });
  await new Promise((r) => other.listen(0, "127.0.0.1", r));
  const away = `http://localhost:${other.address().port}/leaked`;
  const who = (q) =>
    sess[
      Object.fromEntries(
        (q.headers.cookie || "")
          .split("; ")
          .filter(Boolean)
          .map((x) => x.split("=")),
      ).sid
    ];
  const publish = () => {
    for (const s of [...streams]) {
      if (app.leaky || project.members.has(s.me)) s.send(JSON.stringify({ text: project.text }));
      else {
        streams.delete(s);
        s.end();
      }
    }
  };
  const srv = http.createServer(async (q, r) => {
    seen.push(`${q.method} ${q.url}`);
    const me = who(q),
      u = new URL(q.url, "http://x");
    const j = (s, o) => {
      r.writeHead(s, { "content-type": "application/json" });
      r.end(JSON.stringify(o));
    };
    if (u.pathname === "/login") {
      const n = u.searchParams.get("user"),
        s = randomUUID();
      sess[s] = byLetter[n] || n;
      r.writeHead(302, { "set-cookie": `sid=${s}; HttpOnly; SameSite=Strict; Path=/`, location: "/" });
      return r.end();
    }
    if (u.pathname === "/away") {
      r.writeHead(302, { location: away });
      return r.end();
    }
    if (u.pathname === "/api/me") return me ? j(200, { name: me }) : j(401, {});
    if (u.pathname === "/api/always") return j(200, { ok: true });
    if (u.pathname === "/api/secret") return j(200, { access_token: "supersecret-1234567890", name: me }); // fake value, pragma: allowlist secret
    const m = u.pathname.match(/^\/api\/(invoices|notes|bearer)\/(\d+)$/);
    if (m) {
      const own = Object.keys(users).find((k) => users[k] === +m[2]);
      if (m[1] === "bearer") {
        const t = /^Bearer tok-(\w+)$/.exec(q.headers.authorization || "")?.[1];
        return t ? (t === own ? j(200, { own }) : j(403, {})) : j(401, {});
      }
      if (!me) return j(401, { error: "login" });
      if (m[1] === "notes" && own !== me) return j(403, { error: "no" });
      return j(200, { type: m[1], own });
    }
    const p = u.pathname.match(/^\/api\/projects\/1(?:\/(events|members\/([abc])))?$/);
    if (p) {
      if (!me) return j(401, {});
      if (!project.members.has(me)) return j(403, {});
      if (p[2]) {
        if (me !== "alice") return j(403, {});
        project.members[q.method === "DELETE" ? "delete" : "add"](byLetter[p[2]]);
        return j(200, { ok: true });
      }
      if (p[1] === "events") {
        r.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
        r.write(": hello\n\n");
        // Split every message in two pieces, as a real network does.
        const s = {
          me,
          send: (t) => {
            r.write(`data: ${t.slice(0, 14)}`);
            setTimeout(() => r.write(`${t.slice(14)}\n\n`), 15);
          },
          end: () => r.end(),
        };
        streams.add(s);
        q.on("close", () => streams.delete(s));
        return;
      }
      if (q.method === "PUT") {
        let b = "";
        for await (const d of q) b += d;
        project.text = JSON.parse(b).text;
        j(200, { ok: true });
        if (app.dropOnWrite) for (const k of Object.keys(sess)) delete sess[k];
        return publish();
      }
      return j(200, { text: project.text });
    }
    r.writeHead(200, { "content-type": "text/html", "content-security-policy": "connect-src 'self' ws:" });
    const via = u.searchParams.get("via"),
      open = {
        fetch: `fetch("/api/projects/1/events").then(async(r)=>{const d=r.body.getReader();while(!(await d.read()).done);})`,
        es: `new EventSource("/api/projects/1/events").onmessage=()=>{}`,
        ws: `new WebSocket(location.origin.replace("http","ws")+"/socket").onmessage=()=>{}`,
      }[via];
    r.end(
      `<!doctype html><title>fake ${me || "out"}</title><h1>Hello ${me || "nobody"}</h1><button onclick="document.title='clicked'">Button</button><script>${open || `const t="tok-${me}";fetch("/api/bearer/${users[me] || 0}",{headers:{Authorization:"Bearer "+t}});fetch("/api/invoices/${users[me] || 0}");fetch("/api/notes/${users[me] || 0}")`}</script>`,
    );
  });
  const wss = new WebSocketServer({ noServer: true });
  srv.on("upgrade", (q, sock, head) => {
    const me = who(q);
    if (q.url !== "/socket" || !me || !project.members.has(me)) return sock.destroy();
    wss.handleUpgrade(q, sock, head, (w) => {
      const s = { me, send: (t) => w.send(t), end: () => w.close() };
      streams.add(s);
      w.on("close", () => streams.delete(s));
    });
  });
  await new Promise((r, no) => srv.once("error", no).listen(port, "127.0.0.1", r));
  app.url = `http://127.0.0.1:${srv.address().port}`;
  app.stop = () => {
    for (const w of wss.clients) w.terminate();
    for (const s of [srv, other]) {
      s.closeAllConnections();
      s.close();
    }
  };
  return app;
}
