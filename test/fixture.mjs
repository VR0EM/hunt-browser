// Fake app for the tests and the demo: alice (1), bob (2) and carol (3).
// invoices leaks, notes is closed, bearer wants a token from the page's memory, /away redirects to another host.
// Project 1 belongs to alice and has streams. With leaky = true an open stream survives losing access: the bug to find.
// /api/graphql: project leaks, note is closed, and SaveNote is a mutation (counted in `saved`). GetTeam (leaks), SeenTeam (a mutation) and
// GetMystery are stored: the app only sends their number. What the first two do is in the script of the page.
// `seen` records what the server really gets.
import http from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import { board, signIn } from "../demo/board.mjs";

// Nobody is there to click the macOS keychain question on a build server.
export const CI_ARGS = process.env.CI && process.platform === "darwin" ? ["--use-mock-keychain"] : [];
const STYLE = `<style>:root{color-scheme:light dark}body{margin:0;font:16px/1.5 system-ui,sans-serif;background:light-dark(#f6f7f9,#191b1f);color:light-dark(#1b1f27,#e9ebef)}
header{padding:16px 32px;font-weight:600;background:light-dark(#fff,#22252b);border-bottom:1px solid light-dark(#e2e5ea,#33373f)}main{max-width:640px;padding:40px 32px}
h1{margin:0;font-size:28px}p{margin:8px 0 24px;color:light-dark(#5a6270,#a5acb8)}button{padding:9px 16px;border:0;border-radius:6px;font:inherit;background:light-dark(#23314f,#dfe6f5);color:light-dark(#fff,#1a2540)}</style>`;

/** What the button does: two GraphQL queries and a mutation. */
const WORK = `function work(){for(const [operationName,query] of [["GetProject","query GetProject($id: ID!) { project(id: $id) { __typename id owner } }"],["GetNote","query GetNote($id: ID!) { note(id: $id) { __typename id owner } }"],["SaveNote","mutation SaveNote($id: ID!) { saveNote(id: $id) { ok } }"]])fetch("/api/graphql",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({operationName,query,variables:{id:MY_NUMBER}})});for(const operationName of ["GetTeam","SeenTeam","GetMystery"])fetch("/api/graphql",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({operationName,variables:{id:MY_NUMBER},extensions:{persistedQuery:{version:1,sha256Hash:"stored-"+operationName}}})})}const documents=[{kind:"Document",definitions:[{kind:"OperationDefinition",operation:"query",name:{kind:"Name",value:"GetTeam"}}]},{kind:"Document",definitions:[{kind:"OperationDefinition",operation:"mutation",name:{kind:"Name",value:"SeenTeam"}}]}];`;

export async function start({ port = 0, leaky = true } = {}) {
  const users = { alice: 1, bob: 2, carol: 3 },
    byLetter = { a: "alice", b: "bob", c: "carol" };
  const sess = {},
    seen = [],
    outside = [],
    streams = new Set();
  const project = { text: "start", members: new Set(["alice", "bob", "carol"]) };
  const app = { leaky, project, seen, outside, sess, saved: 0, dropOnWrite: false };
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
    app.onSeen?.(seen.at(-1), q.headers);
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
      r.writeHead(302, {
        "set-cookie": `sid=${s}; HttpOnly; SameSite=Strict; Path=/`,
        location: u.searchParams.has("board") ? "/board" : "/",
      });
      return r.end();
    }
    // The pages of the demo. Any password will do; you+acme-c@example.com is carol.
    if (u.pathname === "/signin") {
      if (q.method !== "POST") {
        r.writeHead(200, { "content-type": "text/html" });
        return r.end(signIn());
      }
      let b = "";
      for await (const d of q) b += d;
      const s = randomUUID();
      sess[s] = byLetter[/([abc])@/.exec(new URLSearchParams(b).get("email"))?.[1]];
      r.writeHead(302, { "set-cookie": `sid=${s}; HttpOnly; SameSite=Strict; Path=/`, location: "/board" });
      return r.end();
    }
    if (u.pathname === "/board") {
      r.writeHead(me ? 200 : 302, { "content-type": "text/html", ...(me ? {} : { location: "/signin" }) });
      return r.end(me && board(me));
    }
    if (u.pathname === "/api/board")
      return project.members.has(me) ? j(200, { text: project.text, members: [...project.members] }) : j(403, {});
    // Shows its button late, asks "are you sure?", and says what the answer was.
    if (u.pathname === "/slow") {
      r.writeHead(200, { "content-type": "text/html" });
      return r.end(
        `<!doctype html><title>Slow</title><h1></h1><script>setTimeout(()=>{document.body.innerHTML='<h1>Ready</h1><p>Nothing yet</p><button onclick="document.querySelector(\\'p\\').textContent=confirm(\\'Really?\\')?\\'Removed\\':\\'Kept\\'">Remove</button>'},900)</script>`,
      );
    }
    if (u.pathname === "/away") {
      r.writeHead(302, { location: away });
      return r.end();
    }
    if (u.pathname === "/api/me") return me ? j(200, { name: me }) : j(401, {});
    if (u.pathname === "/api/moved") {
      r.writeHead(302, { location: "/api/projects/1" });
      return r.end();
    }
    // The allowed user gets the final address, everyone else the login page.
    if (u.pathname === "/api/login-or-moved") {
      r.writeHead(302, { location: project.members.has(me) ? "/api/projects/1" : "/welcome" });
      return r.end();
    }
    // As GraphQL does it: always 200, also when it refuses.
    if (u.pathname === "/api/soft") return j(200, project.members.has(me) ? { owner: "alice" } : { errors: ["no access"] });
    if (u.pathname === "/api/always") return j(200, { ok: true });
    if (u.pathname === "/api/secret") return j(200, { access_token: "supersecret-1234567890", name: me }); // fake value, pragma: allowlist secret
    if (u.pathname === "/api/graphql" && q.method === "POST") {
      let b = "";
      for await (const d of q) b += d;
      const { query, variables, extensions } = JSON.parse(b),
        stored = extensions?.persistedQuery.sha256Hash,
        own = Object.keys(users).find((k) => users[k] === variables?.id),
        no = (message, data = null) => j(200, { data, errors: [{ message }] });
      if (!query && !/^stored-(GetTeam|SeenTeam)$/.test(stored)) return no("PersistedQueryNotFound");
      if (!me) return no("log in first");
      if (stored === "stored-GetTeam") return j(200, { data: { team: { __typename: "Team", id: variables.id, owner: own } } });
      if (stored) return j(200, { data: { seenTeam: { ok: !!++app.saved } } });
      if (/^mutation/.test(query)) return j(200, { data: { saveNote: { ok: !!++app.saved } } });
      if (/note\(/.test(query) && own !== me) return no("not yours", { note: null });
      return j(200, {
        data: { [/note\(/.test(query) ? "note" : "project"]: { __typename: "Thing", id: variables.id, owner: own } },
      });
    }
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
      `<!doctype html><title>Acme (${me || "logged out"})</title>${STYLE}<header>Acme Projects</header><main><h1>Hello ${me || "nobody"}</h1><p>${me ? "You have 1 project." : "Log in to see your projects."}</p><button onclick="document.title='clicked';work()">${me ? "Open project" : "Log in"}</button></main><script>${WORK.replaceAll("MY_NUMBER", users[me] || 0)}${open || `const t="tok-${me}";fetch("/api/bearer/${users[me] || 0}",{headers:{Authorization:"Bearer "+t}});fetch("/api/invoices/${users[me] || 0}");fetch("/api/notes/${users[me] || 0}");fetch("/api/graphql",{method:"POST",headers:{"Content-Type":"application/json"},body:'{"operationName":"GetProjects"}'})`}</script>`,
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
  app.dropStreams = () => {
    for (const s of streams) s.end();
    streams.clear();
  };
  app.stop = () => {
    for (const w of wss.clients) w.terminate();
    for (const s of [srv, other]) {
      s.closeAllConnections();
      s.close();
    }
  };
  return app;
}
