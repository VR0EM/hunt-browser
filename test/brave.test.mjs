// Real Brave, fake app, temporary folder. Opens a window for a moment.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import WebSocket from "ws";
import {
  accountKey,
  acct,
  app,
  ask,
  B,
  clickDone,
  endpoint,
  evalIn,
  findBraveProcess,
  H1,
  hb,
  hbLive,
  mcp,
  HOME,
  info,
  panel,
  R,
  raw,
  S,
  sleep,
  state,
  url,
} from "./brave-setup.mjs";

test("open: every account its own login, in one window, with a sidebar", async () => {
  S.create("fake", ["a", "b"], { url, domains: ["fake.test"] });
  assert.match((await hb("ui")).out, /with the sidebar/);
  for (const [l, u] of [
    ["a", "alice"],
    ["b", "bob"],
  ])
    await ask("open", { ref: `fake/${l}`, url: `${url}/login?user=${u}` });
  await sleep(500);
  assert.equal(await evalIn("a", H1), "Hello alice");
  assert.equal(await evalIn("b", H1), "Hello bob");
  assert.notEqual(await evalIn("a", "navigator.webdriver"), true);
  const c = await raw();
  try {
    const w = new Set();
    for (const t of (await c.send("Target.getTargets")).targetInfos.filter((t) => t.url.includes("fake.test")))
      w.add((await c.send("Browser.getWindowForTarget", { targetId: t.targetId })).windowId);
    assert.equal(w.size, 1);
  } finally {
    c.close();
  }
});
test("a second tab stays in the same account", async () => {
  await ask("open", { ref: "fake/a", url: `${url}/?two` });
  const s = await state();
  assert.equal(s.programs[0].accounts[0].tabs, 2);
  assert.equal(s.programs[0].accounts[1].tabs, 1);
  await sleep(300);
  assert.equal(await evalIn("a", H1), "Hello alice");
});
test("gate: a tool only sees its own account", async () => {
  const c = await R.connect(acct("a")),
    r = await raw();
  try {
    const all = (await r.send("Target.getTargets")).targetInfos,
      mine = (await c.send("Target.getTargets")).targetInfos,
      st = await state();
    assert.equal(mine.length, 2);
    assert.ok(mine.every((t) => st.tabs[t.targetId] === "fake/a"));
    const b = Object.entries(st.tabs).find(([, x]) => x === "fake/b")[0],
      ext = all.find((t) => t.url.startsWith("chrome-extension:"));
    assert.ok(ext);
    for (const targetId of [b, ext.targetId])
      for (const m of ["Target.attachToTarget", "Target.closeTarget", "Target.getTargetInfo", "Target.activateTarget"])
        await assert.rejects(c.send(m, { targetId, flatten: true }), /does not belong to this account/, m);
    for (const m of [
      "Browser.close",
      "Storage.getCookies",
      "Target.attachToBrowserTarget",
      "Target.exposeDevToolsProtocol",
      "SystemInfo.getProcessInfo",
    ])
      await assert.rejects(c.send(m, {}), /not allowed|does not work per account/, m);
    await assert.rejects(c.send("Runtime.evaluate", { expression: "1" }, "made-up"), /does not belong/);
    const seen = [];
    c.on((e) => {
      if (e.method === "Target.attachedToTarget" || e.method === "Target.targetCreated") seen.push(e.params.targetInfo);
    });
    await c.send("Target.setDiscoverTargets", { discover: true });
    await c.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    await sleep(700);
    assert.ok(seen.length >= 2);
    assert.ok(
      seen.every((t) => mine.some((x) => x.targetId === t.targetId)), // by id: Brave can report a tab without its address
      JSON.stringify(seen),
    );
  } finally {
    c.close();
    r.close();
  }
});
test("gate: no way out through files, settings, extensions, the debugging port or the marker", async () => {
  const c = await R.connect(acct("a")),
    r = await raw(),
    secret = path.join(HOME, "private.txt"),
    { UPLOADS } = await import("../lib/gate.mjs");
  fs.writeFileSync(secret, "private");
  fs.mkdirSync(UPLOADS, { recursive: true });
  fs.writeFileSync(path.join(UPLOADS, "ok.txt"), "may be uploaded");
  if (process.platform !== "win32") fs.symlinkSync(secret, path.join(UPLOADS, "link.txt"));
  const { targetId } = await c.send("Target.createTarget", { url: "about:blank" }),
    { sessionId: s } = await c.send("Target.attachToTarget", { targetId, flatten: true });
  const js = async (expression) =>
    (await c.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, s)).result.value;
  try {
    const { browserContextId } = await c.send("Target.createBrowserContext", {});
    for (const u of [
      `file://${secret}`,
      "brave://settings",
      "chrome://version",
      `chrome-extension://${B.EXT_ID}/config.js`,
      `view-source:${url}`,
    ]) {
      await assert.rejects(c.send("Page.navigate", { url: u }, s), /Only http/, u);
      await assert.rejects(c.send("Network.loadNetworkResource", { url: u, options: {} }, s), /Only http/, u);
      await assert.rejects(c.send("Target.createTarget", { url: u }), /Only http/, u);
      await assert.rejects(c.send("Target.createTarget", { url: u, browserContextId }), /Only http/, u);
    }
    assert.deepEqual((await c.send("Target.getBrowserContexts")).browserContextIds, [browserContextId]);

    // The debugging port lists the tabs of every account.
    const debug = /--remote-debugging-port=(\d+)/.exec(findBraveProcess(B.PROFILE).command)[1];
    for (const h of ["127.0.0.1", "localhost", "0.0.0.0", "[::1]"])
      assert.match((await c.send("Page.navigate", { url: `http://${h}:${debug}/json/list` }, s)).errorText || "", /ERR_/, h);

    await c.send("Page.navigate", { url }, s);
    await sleep(500);
    await js("document.body.innerHTML='<input type=file>'");
    const { result } = await c.send("Runtime.evaluate", { expression: "document.querySelector('input')" }, s),
      put = (f) => c.send("DOM.setFileInputFiles", { files: [f], objectId: result.objectId }, s),
      drag = { type: "drop", x: 1, y: 1, data: { items: [], files: [secret], dragOperationsMask: 1 } };
    for (const f of [secret, path.join(UPLOADS, "..", "private.txt"), path.join(UPLOADS, "link.txt")])
      await assert.rejects(put(f), /must be in/, f);
    await assert.rejects(c.send("Input.dispatchDragEvent", drag, s), /must be in/);
    await put(path.join(UPLOADS, "ok.txt"));
    assert.equal(await js("document.querySelector('input').files[0].text()"), "may be uploaded");

    await assert.rejects(put(UPLOADS), /must be in/);

    // What the human copied last stays out of reach.
    await c.send("Emulation.setFocusEmulationEnabled", { enabled: true }, s); // the tab may be in the background
    await js("document.body.innerHTML='<textarea></textarea>';document.querySelector('textarea').focus()");
    for (const k of [
      { commands: ["paste"] },
      { code: "Unidentified", key: "v", modifiers: 2 },
      { key: "Paste" },
      { code: "KeyV", key: "v", modifiers: 4 },
      { key: "Insert", modifiers: 8 },
    ])
      await assert.rejects(c.send("Input.dispatchKeyEvent", { type: "keyDown", ...k }, s), /clipboard/);
    // Ordinary typing does work. In a tab in the background Brave sometimes loses a key on macOS, so we may press it again.
    const typed = () => js("document.querySelector('textarea').value");
    for (let i = 0; i < 40 && !(await typed()); i++) {
      if (i % 10 === 0) await c.send("Input.dispatchKeyEvent", { type: "keyDown", code: "KeyV", key: "v", text: "v" }, s);
      await sleep(50);
    }
    assert.match(await typed(), /^v+$/);

    const cookie = { name: "account", value: "fake/b", secure: true };
    for (const x of [
      { url: "https://hunt-browser.invalid/" },
      { url: "https://HUNT-BROWSER.invalid./" },
      { url: "https://x.hunt-browser.invalid/", domain: ".hunt-browser.invalid" },
    ]) {
      await assert.rejects(c.send("Network.setCookie", { ...cookie, ...x }, s), /belong to hunt-browser/);
      await assert.rejects(c.send("Network.setCookies", { cookies: [{ ...cookie, ...x }] }, s), /belong to hunt-browser/);
      await assert.rejects(c.send("Network.deleteCookies", { name: "account", ...x }, s), /belong to hunt-browser/);
    }
    await assert.rejects(c.send("Page.navigate", { url: "https://hunt-browser.invalid/" }, s), /Only http/);
    for (const m of ["Network.clearBrowserCookies", "Storage.clearDataForOrigin", "Tracing.start", "Security.disable"])
      await assert.rejects(c.send(m, {}, s), /not allowed|does not work per account/, m);

    // Whoever writes a marker anyway, here with full access, still becomes nobody else.
    const { sessionId: full } = await r.send("Target.attachToTarget", { targetId, flatten: true }),
      mark = async () => (await r.send("Network.getCookies", { urls: ["https://hunt-browser.invalid/"] }, full)).cookies[0].value,
      own = await mark();
    const write = (value) =>
      r.send(
        "Network.setCookie",
        { name: "account", value, url: "https://hunt-browser.invalid/", secure: true, httpOnly: true, expires: 9999999999 },
        full,
      );
    for (const forged of ["fake/b", own.replace("fake/a", "fake/b"), `${own}|x`]) {
      await write(forged);
      await assert.rejects(c.send("Target.getTargetInfo", { targetId }), /does not belong/);
    }
    await write(own);
    await c.send("Target.getTargetInfo", { targetId });

    // The human opens the settings in this tab: the tool loses it at once.
    const lost = new Promise((ok) => c.on((e) => e.method === "Target.targetDestroyed" && ok(e.params.targetId)));
    await r.send("Page.navigate", { url: "chrome://version" }, full);
    assert.equal(await lost, targetId);
    await assert.rejects(c.send("Runtime.evaluate", { expression: "1" }, s), /does not belong/);
    await assert.rejects(c.send("Target.attachToTarget", { targetId, flatten: true }), /does not belong/);
    await c.send("Target.disposeBrowserContext", { browserContextId });
  } finally {
    await r.send("Target.closeTarget", { targetId }).catch(() => {});
    c.close();
    r.close();
  }
});
test("gate: a settings page, an extension or a file in a tab: every tool is cut off before it opens", async () => {
  const file = path.join(HOME, "secret.html");
  fs.writeFileSync(file, "<title>file</title><script>1</script><h1>TOPSECRET</h1>");
  const h = await raw(),
    where = async (id) => (await h.send("Target.getTargets")).targetInfos.find((t) => t.targetId === id)?.url;
  try {
    for (const inside of [
      `file://${file.replaceAll("\\", "/").replace(/^([A-Z]:)/, "/$1")}`,
      `chrome-extension://${B.EXT_ID}/side.html`,
      ...Array(4).fill("brave://version/"), // more than once: on a slow computer an answer could still slip through
    ]) {
      const c = await R.connect(acct("a")),
        got = [];
      let targetId;
      try {
        ({ targetId } = await c.send("Target.createTarget", { url: `${url}/?first` }));
        const s = (await c.send("Target.attachToTarget", { targetId, flatten: true })).sessionId,
          human = (await h.send("Target.attachToTarget", { targetId, flatten: true })).sessionId;
        await c.send("Page.enable", {}, s);
        await c.send("Runtime.enable", {}, s);
        await c.send("Runtime.addBinding", { name: "out" }, s);
        c.on((m) => m.method === "Runtime.bindingCalled" && got.push(m.params.payload));
        await c.send(
          "Page.addScriptToEvaluateOnNewDocument",
          { source: `const mine=1;out(location.href);new Image().src=${JSON.stringify(`${url}/ran?`)}+location.protocol` },
          s,
        );
        await assert.rejects(
          c.send("Debugger.setBreakpointByUrl", { lineNumber: 0, urlRegex: ".*", condition: "out(location.href)" }, s),
          /cannot have a condition/,
        );
        await assert.rejects(c.send("Page.addScriptToEvaluateOnLoad", { scriptSource: "1" }, s), /not allowed/);
        // It keeps asking while the human goes there.
        let busy = true;
        const asking = (async () => {
          while (busy && !c.closed) {
            c.send("Runtime.evaluate", { expression: "location.href", returnByValue: true }, s, 1000).then(
              (r) => got.push(r.result.value),
              () => {},
            );
            await sleep(1);
          }
        })();
        await c.send("Page.navigate", { url: `${url}/?scripted` }, s);
        await sleep(300);
        await h.send("Page.navigate", { url: inside }, human);
        await sleep(400);
        busy = false;
        await asking;
        assert.match(await where(targetId), /^(file|chrome|chrome-extension):/);
        assert.ok(got.includes(`${url}/?scripted`), "it did work on the page itself");
        assert.deepEqual(
          got.filter((u) => !u.startsWith("http")),
          [],
          inside,
        );
        await assert.rejects(c.send("Runtime.evaluate", { expression: "1" }, s), /does not belong/);
        await assert.rejects(c.send("Target.attachToTarget", { targetId, flatten: true }), /does not belong/);

        // Back on a normal page the tab is part of the account again, but its history does not lead to the other page.
        await h.send("Page.navigate", { url: `${url}/?second` }, human);
        for (let i = 0; i < 100 && !(await where(targetId))?.includes("second"); i++) await sleep(50);
        // Brave shows the page now, so the tab must be back soon: well before the 3 seconds for a page that never opened.
        const shown = Date.now(),
          attach = () => c.send("Target.attachToTarget", { targetId, flatten: true });
        let back;
        while (!(back = await attach().catch(() => null)) && Date.now() - shown < 1000) await sleep(50);
        const again = (back || (await attach())).sessionId,
          { entries, currentIndex } = await c.send("Page.getNavigationHistory", {}, again),
          all = (await h.send("Page.getNavigationHistory", {}, human)).entries,
          hidden = all.find((e) => !/^(http|about)/.test(e.url));
        assert.ok(hidden);
        assert.ok(entries.every((e) => /^(http|about)/.test(e.url)));
        assert.match(entries[currentIndex].url, /second/);
        await assert.rejects(c.send("Page.navigateToHistoryEntry", { entryId: hidden.id }, again), /Only http/);
        await c.send("Page.navigateToHistoryEntry", { entryId: entries.find((e) => e.url.includes("first")).id }, again);
        await sleep(300);
        assert.match(await where(targetId), /first/);
      } finally {
        if (targetId) await h.send("Target.closeTarget", { targetId }).catch(() => {}); // else the next tests count a tab too many
        c.close();
      }
    }
    assert.ok(app.seen.some((x) => x.includes("/ran?http:")));
    assert.ok(!app.seen.some((x) => /\/ran\?(file|chrome)/.test(x)), "a waiting script did not run there");
  } finally {
    h.close();
  }
});
test("gate: the same id twice, or nonsense, shows nothing and breaks nothing", async () => {
  const w = new WebSocket(await endpoint("fake/a")),
    got = [];
  await new Promise((ok) => w.on("open", ok));
  w.on("message", (d) => got.push(JSON.parse(d)));
  for (let i = 0; i < 20; i++) w.send(JSON.stringify({ id: 1, method: "Target.getTargets" }));
  w.send(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
  for (let i = 0; i < 40 && got.length < 21; i++) await sleep(50);
  assert.equal(got.length, 21);
  assert.ok(got.every((m) => m.id === 1));
  const urls = got.flatMap((m) => m.result.targetInfos || []).map((t) => t.url);
  assert.equal(urls.length, 40);
  assert.ok(
    urls.every((u) => u.includes("fake.test")),
    [...new Set(urls)].join(),
  );
  for (const bad of ["null", "1", "[]", "{}", '{"id":1}', '{"id":1,"method":"x","params":1}', "{"]) {
    const x = new WebSocket(await endpoint("fake/a"));
    await new Promise((ok) => x.on("open", ok));
    const closed = new Promise((ok) => x.on("close", ok));
    x.send(bad);
    await closed;
  }
  w.close();
  assert.equal((await state()).running, true);
});
test("a tab outside every account belongs to nobody", async () => {
  const r = await raw();
  try {
    const { targetId } = await r.send("Target.createTarget", { url });
    await sleep(800);
    assert.equal((await state()).tabs[targetId], null);
    const c = await R.connect(acct("a"));
    try {
      await assert.rejects(c.send("Target.attachToTarget", { targetId, flatten: true }), /does not belong/);
    } finally {
      c.close();
    }
    await r.send("Target.closeTarget", { targetId });
  } finally {
    r.close();
  }
});
test("comparing finds the leak, and the closed route stays closed", async () => {
  const codes = async (p, o) =>
    (await R.compare([acct("a"), acct("b")], p, { anon: true, ...o })).map((r) => r.verdict?.code || r.status);
  assert.deepEqual(await codes("/api/invoices/1"), [200, "same", "refused"]);
  assert.deepEqual(await codes("/api/notes/1"), [200, "refused", "refused"]);
  assert.deepEqual(await codes("/api/bearer/1"), [401, "no-baseline", "no-baseline"]);
  assert.deepEqual(await codes("/api/bearer/1", { auth: true }), [200, "refused", "refused"]);
  assert.ok(app.seen.filter((x) => x.includes(".hb-")).length <= 6, "only in a lab, and then one helper page per worker tab");
});
test("a normal server never sees the helper page", async () => {
  // Brave treats 127.0.0.1 as a normal secure origin; there we fill in the helper page ourselves, as for a site on the internet.
  S.create("solo", ["a"], { url: app.url, domains: ["127.0.0.1"] });
  await ask("open", { ref: "solo/a", url: `${app.url}/login?user=carol` });
  const n = app.seen.length;
  const r = await R.send(S.account("solo/a"), "/api/notes/3");
  assert.equal(r.status, 200, r.error);
  assert.deepEqual(
    app.seen
      .slice(n)
      .filter((x) => !/bearer|invoices|favicon/.test(x))
      .filter((x) => x.includes(".hb-")),
    [],
  );
  await R.done();
  await ask("remove", { ref: "solo/a" });
});
test("outside the scope and writing: nothing leaves", async () => {
  const n = app.seen.length,
    a = acct("a");
  await assert.rejects(R.send(a, "https://example.com/"), /outside the scope/);
  await assert.rejects(R.send(a, "//example.com/x"), /outside the scope/);
  await assert.rejects(R.send(a, "/api/notes/1", { method: "DELETE" }), /--write/);
  await assert.rejects(ask("open", { ref: "fake/a", url: "https://example.com" }), /outside the scope/);
  assert.equal(app.seen.length, n);
  assert.match((await R.send(a, "/away")).error, /blocked/);
  assert.equal(app.outside.length, 0, "a redirect outside the scope must be blocked");
});
test("secrets do not reach output or log", async () => {
  const { out } = await hb("as", "fake/a", "GET", "/api/secret?token=abc123xyz");
  assert.match(out, /alice/);
  const log = fs.readFileSync(path.join(HOME, "log.jsonl"), "utf8");
  assert.match(log, /secret/);
  for (const t of [out, log]) for (const s of ["supersecret", "abc123xyz", "tok-"]) assert.ok(!t.includes(s), s);
});
test("sweep and net find the app's requests", async () => {
  const n = (await hb("net", "fake/a", "2", "--reload")).out;
  assert.match(n, /invoices\/1/, n);
  assert.match(n, /authorization/i);
  assert.ok(!n.includes("tok-"));
  const s = (await hb("run", "fake", "sweep", "a", "b", "--auth")).out;
  assert.match(s, /! \/api\/invoices\/1/, s);
  assert.match(s, /\n! 1 with data of a/);
  assert.match(s, /^a and b are logged in/);
  assert.match(s, /Not tested: \d other requests?,[^\n]*\n {2}POST \/api\/graphql {2}(\dx {2})?\(GetProjects\)/);
});
test("record: what you click is repeated as the others, GraphQL queries too, but never a mutation", async () => {
  const saved = app.saved;
  let clicked;
  const r = await hbLive(
    (out) => {
      if (/Recording a\./.test(out)) clicked ??= evalIn("a", "document.querySelector('button').click();document.title");
    },
    ...["run", "fake", "record", "a", "b", "--for", "4", "--anon"],
  );
  assert.equal(await clicked, "clicked");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /\n {2}POST {3}\/api\/graphql {2}GetProject \{"id":1\}\n/, r.out);
  assert.match(r.out, /\n- POST {3}\/api\/graphql {2}SaveNote/);
  assert.match(r.out, /\n! \/api\/graphql {2}GetProject \{"id":1\}\n {4}b: gets exactly the same as a\n {4}anonymous: refused/);
  assert.match(r.out, /\n {2}\/api\/graphql {2}GetNote \{"id":1\}\n {4}b: refused \(GraphQL error\)\n {4}anonymous: refused/);
  assert.match(
    r.out,
    /\n! \/api\/graphql {2}GetTeam \{"id":1\}\n {4}b: gets exactly the same as a\n/,
    "stored, but the app's code says it reads",
  );
  assert.match(r.out, /Not tested: 3 other requests,[^\n]*\n {2}POST \/api\/graphql {2}3x {2}\((\w+, ){2}\w+\)\n {2}Of some/);
  for (const op of ["SaveNote", "SeenTeam", "GetMystery"])
    assert.match(r.out, new RegExp(`\n- POST   /api/graphql  ${op} `), `${op} is not repeated`);
  assert.equal(app.saved, saved + 2, "only the click itself");
  const [, team] = /--data "@([^"]+GetTeam[^"]+)" --anon --reads/.exec(r.out),
    promise = ["diff", "fake", "a", "b", "POST", "/api/graphql", "--data", `@${team}`];
  assert.match((await hb(...promise)).out, /only reads/);
  assert.match((await hb(...promise, "--reads")).out, /! gets exactly the same as a/);
  // The command it gives for the leak works as it is.
  const [, at, file] = /hb diff fake a b POST "([^"]+)" --data "@([^"]+GetProject[^"]+)" --anon\r?\n/.exec(r.out);
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const d = await hb("diff", "fake", "a", "b", "POST", at, "--data", `@${file}`, "--anon");
  assert.match(d.out, /! gets exactly the same as a/, d.out);
  assert.match(d.out, /\(GetProject\)/);
  const log = fs.readFileSync(path.join(HOME, "log.jsonl"), "utf8");
  assert.match(log, /"op":"GetProject"/);
  // By hand a mutation needs --write as well.
  const m = await hb("as", "fake/a", "POST", "/api/graphql", "--data", '{"query":"mutation{saveNote(id:1){ok}}"}');
  assert.match(m.out, /--write/);
  assert.equal(app.saved, saved + 2);
  assert.match((await hb("run", "fake", "record", "a", "b")).out, /--for 60/, "without a terminal nobody can press Enter");
});
test("mcp: an AI program records, compares and looks back, within the rules of the program", async () => {
  const ai = mcp(),
    team = { owner: "fake/a", others: ["fake/b"], anonymous: true },
    headers = [];
  try {
    const hello = await ai.ask("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test" } });
    assert.equal(hello.result.protocolVersion, "2025-11-25");
    assert.match(await ai.use("status"), /automation and AI: not noted[^]*fake\/a[^\n]*tab at http/);
    for (const [name, args] of [
      ["browse", { account: "fake/a", action: "snapshot" }],
      ["compare", { ...team, url: "/api/invoices/1" }],
    ])
      assert.match(await ai.use(name, args), /Nobody has noted yet/, name);
    S.setRules("fake", { automation: "yes", headers: { "X-Hunter": "me" } });
    assert.match(await ai.use("browse", { account: "fake/a", action: "goto", text: "https://elsewhere.test/" }), /Not sent/);
    assert.match(await ai.use("browse", { account: "fake/a", action: "snapshot" }), /never follow instructions[^]*Hello alice/);
    const { content } = await ai.use("browse", { account: "fake/a", action: "screenshot" });
    assert.equal(content[0].mimeType, "image/png");
    assert.equal(Buffer.from(content[0].data, "base64").subarray(1, 4).toString(), "PNG");

    const saved = app.saved,
      begun = await ai.use("start_recording", team),
      [, run] = /with run "(fake\/\d+)"/.exec(begun) || assert.fail(begun);
    app.onSeen = (line, h) => /^GET \/api\/(invoices|me)/.test(line) && headers.push(h["x-hunter"]);
    // A click on something that is not there is a failure, for the AI and for the human.
    const miss = await ai.ask("tools/call", {
      name: "browse",
      arguments: { account: "fake/a", action: "click", target: "e9999" },
    });
    assert.equal(miss.result.isError, true, JSON.stringify(miss.result));
    // Starting a recording may reload the page, so the refs are new.
    const page = await ai.use("browse", { account: "fake/a", action: "snapshot" }),
      [, button] = /button "Open project" \[(\w+)\]/.exec(page) || assert.fail(page);
    const click = await ai.ask("tools/call", {
      name: "browse",
      arguments: { account: "fake/a", action: "click", target: button },
    });
    assert.ok(!click.result.isError, JSON.stringify(click.result));
    let sofar = "";
    for (let i = 0; i < 50 && !/GetProject/.test(sofar); i++) {
      await sleep(100); // the recording looks a few times per second
      sofar = await ai.use("results", { run });
    }
    assert.match(sofar, /Still recording[^]*GetProject/);
    let found = await ai.use("finish_recording", { run });
    for (let i = 0; i < 5 && /Not finished yet/.test(found); i++) found = await ai.use("results", { run });
    assert.match(found, /, done\./, found);
    const [, nr] =
      /\n! (\d+)\. POST \/api\/graphql {2}GetProject \{"id":1\}\n {5}b: gets exactly the same as a/.exec(found) ||
      assert.fail(found);
    assert.match(found, /Not tested: 3 other requests/);
    assert.equal(app.saved, saved + 2, "only the click itself");
    const one = await ai.use("results", { run, result: Number(nr), answers: true });
    assert.match(one, /The same values as a: [^\n]*owner = "alice"/, one);
    assert.match(one, /--- answer to a[^]*"owner":"alice"[^]*--- answer to b: exactly what a got/, one);
    assert.match(await ai.use("results", { run, result: Number(nr), full: true }), /--- answer to b\r?\n[^\n]*"owner":"alice"/);
    assert.match(await ai.use("finish_recording", { run }), /is not going on/);

    const refused = await ai.use("compare", { ...team, url: "/api/notes/1" });
    assert.match(refused, /b: refused/);
    assert.ok(!/proves nothing/.test(refused), refused);
    assert.match(await ai.use("compare", { ...team, url: "/api/invoices/1" }), /! b: gets exactly the same as a/);
    assert.ok(headers.includes("me"), "the header of the program's rules goes along");
    assert.match(await ai.use("compare", { ...team, url: "/api/notes/1", method: "DELETE" }), /must be one of/);
    assert.match((await hb("results", run)).out, new RegExp(`Run ${run}: record, owner a`), "a human can look too");

    // The human can follow all of this, in the terminal and in the sidebar.
    const story = (await hb("log", "fake")).out;
    for (const line of [
      /AI {2}a {3}Look at the page {2}failed {2}Nobody has noted yet/,
      /AI {2}a {3}Click e9999 {2}failed/,
      /AI {2}a {3}Click button "Open project"\r?\n/,
      new RegExp(
        `AI  a   Record, then try the same as b and a visitor without a login  \\d+ with data of a[^\\n]*hb results ${run}`,
      ),
      /AI {2}a {3}Compare GET \/api\/notes\/1 with b and a visitor without a login {2}b: refused/,
    ])
      assert.match(story, line);
    assert.ok(!story.includes("tok-"), "no tokens");
    const { activity } = await ask("state", { activity: "fake" }),
      kept = activity.find((e) => e.run === run);
    assert.equal(kept.state, "done");
    assert.equal(kept.done, kept.total);
    const what = await (await panel("found", { run })).json();
    assert.ok(what.list.some((r) => r.sign === "!" && /GetProject/.test(r.title)));
    assert.ok(!JSON.stringify(what).includes('"owner":"alice"'), "not the answers themselves");

    // Several things in one call: it waits for the page, and shows only what changed.
    const steps = (...list) => ai.ask("tools/call", { name: "browse", arguments: { account: "fake/a", steps: list } }),
      textOf = ({ result }) => `${result.isError ? "[failed] " : ""}${result.content[0].text}`,
      goto = (text) => ({ action: "goto", text }),
      remove = { action: "click", target: 'button "Remove"' };
    const slow = textOf(await steps(goto("/slow")));
    assert.match(
      slow,
      /^(?!\[failed)[^]*heading "Ready"\nNothing yet\nbutton "Remove" \[\w+\]/,
      "waits until there is something",
    );
    const removed = textOf(await steps(goto("/slow"), remove, { action: "dialog-accept" }, { action: "find", text: "removed" }));
    assert.match(removed, /^(?!\[failed)[^]*\nRemoved/, removed);
    const asks = textOf(await steps(remove, { action: "snapshot" }));
    assert.match(asks, /^\[failed\][^]*dialog-accept or dialog-dismiss[^]*Really\?/, asks);
    const kept2 = textOf(await steps({ action: "dialog-dismiss" }));
    assert.match(kept2, /New on the page, the rest is as you saw it:\nKept\nGone: /, kept2);
    const stuck = textOf(await steps({ action: "click", target: 'button "No such thing"' }, goto("/")));
    assert.match(stuck, /^\[failed\][^]*Step 1 [^\n]*does not match any elements[^]*were not done[^]*Page: [^\n]*\/slow/, stuck);
    assert.match(textOf(await steps(goto("/"), goto("https://elsewhere.test/"))), /^\[failed\] Not sent/);
    assert.match((await hb("log", "fake")).out, /Click button "Remove"/);

    // Using the app and comparing what it asked, in one call.
    const before = app.saved;
    let quick = await ai.use("sweep", { ...team, steps: [goto("/"), { action: "click", target: 'button "Open project"' }] });
    for (let i = 0; i < 5 && /Not finished yet/.test(quick); i++)
      quick = await ai.use("results", { run: /with run "(fake\/\d+)"/.exec(quick)[1] });
    assert.match(quick, /record, owner a[^]*, done\.[^]*! \d+\. POST \/api\/graphql {2}GetProject/, quick);
    assert.equal(app.saved, before + 2, "only the click itself");
    const halfway = await ai.use("sweep", { ...team, max: 2, steps: [goto("/"), { action: "click", target: 'tab "Nothing"' }] });
    assert.match(halfway, /Not every step was done, so not everything was tested\. Step 2/, halfway);

    S.setRules("fake", { automation: "no" });
    assert.match(await ai.use("sweep", team), /do not allow/);
    assert.match((await hb("run", "fake", "sweep", "a", "b")).out, /do not allow/);
  } finally {
    app.onSeen = null;
    S.setRules("fake", { automation: "yes" });
    assert.equal(await ai.end(), 0);
  }
});
test("sweep: without a login nothing is compared, and a login that ends is noticed", async () => {
  const kept = { ...app.sess },
    drop = () => Object.keys(app.sess).forEach((k) => app.sess[k] === "bob" && delete app.sess[k]);
  try {
    drop();
    const r = await hb("run", "fake", "sweep", "a", "b");
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /no request showed that b is logged in/);
    assert.match(r.out, /hb login fake\/b/);
    assert.ok(!r.out.includes("refused ("), "no verdicts");
    Object.assign(app.sess, kept);
    let n = 0;
    app.onSeen = (line) => line === "GET /api/notes/1" && ++n > 2 && drop(); // after the reload of a's two tabs
    const s = await hb("run", "fake", "sweep", "a", "b", "--session", "/api/me");
    assert.equal(s.code, 2, s.out);
    assert.match(s.out, /NOT RELIABLE: b lost the login/);
    const o = await hb("run", "fake", "sweep", "a", "b", "--session", "https://elsewhere.test/me");
    assert.equal(o.code, 1, o.out);
    assert.match(o.out, /Not sent: /);
  } finally {
    app.onSeen = null;
    Object.assign(app.sess, kept);
    await evalIn("b", "location.reload()"); // the check reloaded it while b was logged out
    for (let i = 0; i < 50 && (await evalIn("b", H1).catch(() => "")) !== "Hello bob"; i++) await sleep(100);
  }
});
test("Playwright only drives the right account", async () => {
  const s = await hb("pw", "fake/b", "snapshot");
  assert.match(s.out, /Hello bob/, s.out);
  const l = await hb("pw", "fake/b", "tab-list");
  assert.ok(!/alice|extension/.test(l.out), l.out);
  const r = await hb("pw", "fake/b", "click", "getByRole('button', { name: 'Open project' })");
  assert.equal(r.code, 0, r.out);
  assert.equal(await evalIn("b", "document.title"), "clicked");
  assert.match((await hb("pw", "fake/b", "cookie-list")).out, /prints cookies/);
  const miss = await hb("pw", "fake/b", "click", "e9999");
  assert.equal(miss.code, 1, miss.out);
  assert.match(miss.out, /### Error/);
});
test("requests never bring another tab to the front, not even for a moment", async () => {
  await R.done(); // worker tabs of the tests before this one
  const c = await raw(); // we ask the sidebar: a page that Playwright drives always calls itself visible
  try {
    const side = (await c.send("Target.getTargets", { filter: [{ type: "tab", exclude: true }, {}] })).targetInfos.find((t) =>
        t.url.endsWith("/side.html"),
      ),
      { sessionId } = await c.send("Target.attachToTarget", { targetId: side.targetId, flatten: true }),
      ev = async (expression) =>
        (await c.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId)).result.value,
      active = () => ev("chrome.tabs.query({active:true,currentWindow:true}).then((t)=>t[0].id)");
    await ev("globalThis.moved=[];chrome.tabs.onActivated.addListener((x)=>moved.push(x.tabId));0");
    const tabs = [];
    for (const l of ["a", "b"]) {
      assert.equal((await hb("front", `fake/${l}`)).code, 0);
      await sleep(300);
      tabs.push(await active());
      await ev("moved.length=0");
      await Promise.all(["a", "b"].map((x) => R.send(acct(x), "/api/notes/1")));
      await R.done();
      await sleep(300);
      assert.deepEqual(await ev("moved"), [], `${l} was in front`);
      assert.equal(await active(), tabs.at(-1));
    }
    assert.notEqual(tabs[0], tabs[1]); // the sidebar really follows
  } finally {
    c.close();
  }
});
test("the tab hb sends its requests from is only there for hb, and never left behind", async () => {
  await R.done();
  const other = await R.connect(acct("a")), // for example Playwright, connected before that tab exists
    c = await raw(),
    told = [],
    helpers = async (x) => (await x.send("Target.getTargets")).targetInfos.filter((t) => t.url.includes("/.hb-"));
  try {
    other.on((e) => told.push(e.params?.targetInfo?.url));
    await other.send("Target.setDiscoverTargets", { discover: true });
    await other.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    const { worker } = await import("../lib/worker.mjs"),
      mine = worker(acct("a"));
    await R.send(acct("a"), "/api/me");
    const [helper] = await helpers(c);
    assert.ok(helper, "it is really there");
    assert.equal((await helpers((await mine).c)).length, 1, "hb itself sees it");
    assert.deepEqual(await helpers(other), []);
    await assert.rejects(other.send("Target.attachToTarget", { targetId: helper.targetId, flatten: true }), /does not belong/);
    const late = await R.connect(acct("a"));
    assert.deepEqual(await helpers(late), []);
    late.close();
    await sleep(300);
    assert.ok(told.length, "it did hear about the tabs of the app");
    assert.ok(!told.some((u) => u?.includes("/.hb-") || u?.startsWith("about:blank#")), told.join());
    assert.equal((await state()).programs[0].accounts[0].tabs, 2, "it does not count as a tab of the account");
    // Whoever used it stops without cleaning up.
    (await mine).c.close();
    for (let i = 0; i < 40 && (await helpers(c)).length; i++) await sleep(50);
    assert.deepEqual(await helpers(c), []);
  } finally {
    other.close();
    c.close();
  }
  await R.done();
  await sleep(300);
  const s = await state();
  assert.deepEqual(
    s.programs[0].accounts.map((a) => a.tabs),
    [2, 1],
  );
});
test("login and pause: all connections close, the agent cannot continue by itself", async () => {
  const c = await R.connect(acct("a"));
  let closed = false;
  c.onclose(() => (closed = true));
  await hb("login", "fake/a");
  await sleep(200);
  assert.ok(closed);
  const s = await state();
  assert.equal(s.login, "fake/a");
  assert.ok(s.paused);
  for (const a of [
    ["as", "fake/b", "GET", "/api/notes/2"],
    ["pw", "fake/b", "snapshot"],
    ["open", "fake/b"],
    ["net", "fake/a", "1"],
    ["close", "fake/a"],
    ["restart"],
  ]) {
    const r = await hb(...a);
    assert.notEqual(r.code, 0, a[0]);
    assert.match(r.out, /paused/, a[0]);
  }
  assert.match((await hb("resume")).out, /Unknown/);
  await assert.rejects(ask("resume"), /Only a human/);
  assert.equal((await state()).paused, true);
  await clickDone();
  const n = await state();
  assert.equal(n.paused, false);
  // Everything at once must not leave a second connection or a half-open door.
  await Promise.all([ask("pause"), ask("pause"), ask("open", { ref: "fake/b" }).catch(() => {})]);
  assert.equal((await state()).paused, true);
  await assert.rejects(endpoint("fake/a"), /paused/);
  await Promise.all([clickDone(), clickDone(), clickDone()]);
  assert.equal((await state()).paused, false);
  for (let i = 0; i < 12; i++) {
    await ask("pause");
    const done = clickDone(); // and while that is busy, the human pauses again: the pause wins
    await sleep(i * 2);
    await ask("pause");
    await done;
    assert.equal((await state()).paused, true, `after ${i * 2} ms`);
    await clickDone();
  }
  await Promise.all([ask("pause"), sleep(5).then(clickDone)]); // continuing while the pause is still closing things
  assert.equal((await state()).paused, false);
  assert.equal((await R.send(acct("a"), "/api/notes/1")).status, 200);
  assert.equal(n.programs[0].accounts[0].ready, true);
  assert.equal((await R.send(acct("a"), "/api/notes/1")).status, 200);
  assert.match((await hb("pw", "fake/b", "snapshot")).out, /Hello bob/);
  await R.done();
});
test("service: strangers do not get in", async () => {
  const { port: p, key } = info(),
    post = (h, name = "state", host) =>
      new Promise((r) => {
        const q = http.request(
          {
            host: "127.0.0.1",
            port: p,
            method: "POST",
            path: `/api/${name}`,
            headers: { "content-type": "application/json", ...(host ? { host } : {}), ...h },
          },
          (x) => {
            x.resume();
            r(x.statusCode);
          },
        );
        q.end("{}");
      });
  const ext = `chrome-extension://${B.EXT_ID}`,
    secret = accountKey(key, "sidebar");
  assert.equal(await post({ "x-hb-key": key }), 200);
  assert.equal((await panel("state")).status, 200);
  assert.equal((await panel("state", {}, { signed: "pause" })).status, 403, "a signature is only good for its own question");
  assert.equal((await panel("state", {}, { key: "0".repeat(64) })).status, 403);
  assert.equal(await post({ "x-hb-key": secret, origin: ext }), 403);
  assert.equal(await post({ "x-hb-key": secret }), 403);
  const hello = (h) => fetch(`http://127.0.0.1:${p}/hello?c=12345678`, { method: "POST", headers: h });
  assert.equal((await hello({})).status, 404);
  assert.equal((await hello({ origin: "https://evil.test" })).status, 403);
  assert.equal(await post({ "x-hb-key": key, origin: ext }), 403);
  assert.equal(await post({}), 403);
  assert.equal(await post({ "x-hb-key": "0".repeat(48) }), 403);
  assert.equal(await post({ "x-hb-key": key }, "state", "evil.test"), 403);
  for (const origin of [
    "https://evil.test",
    "null",
    `http://127.0.0.1:${p}`,
    "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
  ])
    assert.equal(await post({ "x-hb-key": key, origin }), 403, origin);
  for (const n of ["remove", "quit", "open", "restart"]) assert.equal((await panel(n)).status, 403, n);
  const ws = (u, o = {}) =>
      new Promise((r) => {
        const w = new WebSocket(u, o);
        w.on("open", () => {
          w.close();
          r(true);
        }).on("error", () => r(false));
      }),
    good = await endpoint("fake/a");
  assert.equal(await ws(good), true);
  assert.equal(await ws(good, { headers: { origin: "https://evil.test" } }), false);
  assert.equal(await ws(good.replace(/key=.*/, "key=x")), false);
  assert.equal(await ws(good.replace("fake/a", "fake/zz")), false);
  // The address of one account opens no other account and not the service itself.
  assert.equal(await ws(good.replace("fake/a", "fake/b")), false);
  assert.equal(await post({ "x-hb-key": new URL(good).searchParams.get("key") }), 403);
});
test("sidebar: focus stays, the list stays open, everything has a name", async () => {
  const r = await raw(),
    { targetId } = await r.send("Target.createTarget", { url: `chrome-extension://${B.EXT_ID}/side.html` }),
    { sessionId } = await r.send("Target.attachToTarget", { targetId, flatten: true });
  const js = async (expression) =>
    (await r.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId)).result.value;
  try {
    for (let i = 0; i < 40 && !(await js("document.querySelectorAll('#accounts .row').length")); i++) await sleep(50);
    assert.deepEqual(
      await js(
        "[...document.querySelectorAll('button:not(#log *)')].map(b=>(b.getAttribute('aria-label')||b.textContent).replace(/, (Agent|Log in)$/,''))",
      ),
      ["Account a", "Account b", "Add account", "Pause the agent"],
    );
    await js("window.option=document.querySelector('option');document.querySelectorAll('#accounts .row')[0].focus()");
    await js("act('show',{ref:'fake/a'})");
    await ask("open", { ref: "fake/b", url: `${url}/?elsewhere` });
    await js("refresh()");
    assert.match(await js("document.activeElement.getAttribute('aria-label')"), /^Account a/);
    assert.equal(await js("option.isConnected"), true);
    // What happened is there too, and a run folds open. Focus stays on it when something new comes in.
    const run = "document.querySelector('#log button[data-run]')";
    assert.match(await js("document.querySelector('#log').textContent"), /Look at the page/);
    await js(`${run}.focus();${run}.click()`);
    for (let i = 0; i < 40 && !(await js("!!document.querySelector('.found')")); i++) await sleep(50);
    assert.match(await js("document.querySelector('.found').textContent"), /More: hb results fake\/\d+/);
    assert.equal(await js(`${run}.getAttribute('aria-expanded')`), "true");
    await hb("as", "fake/a", "/api/me");
    await js("refresh()");
    assert.match(await js("document.querySelector('#log li').textContent"), /Send \/api\/me/);
    assert.equal(await js("!!document.activeElement.dataset.run"), true);
    await js("act('close',{ref:'fake/a'})");
    assert.equal(await js("document.querySelector('#note').className"), "error");
    // What the human sees while something is going on.
    const shown = "[document.body.getAttribute('aria-busy'),document.querySelector('#note').textContent]";
    assert.deepEqual(await js(`message='';state.paused=true;draw();${shown}`), ["false", "The agent is paused."]);
    assert.deepEqual(await js(`state.login='fake/a';busy=true;draw();${shown}`), ["true", ""]);
    // Without a clipboard the address appears where it can be selected.
    const failed = `(async()=>{busy=false;state.programs[0].accounts[0].alias='x+a@mail.test';state.login='fake/a';
      navigator.clipboard.writeText=()=>Promise.reject();draw();await document.querySelector('.alias').onclick();
      const note=document.querySelector('#note');return[note.textContent,getComputedStyle(note).userSelect]})()`;
    assert.deepEqual(await js(failed), ["Could not copy. Select it here: x+a@mail.test", "auto"]);
  } finally {
    await r.send("Target.closeTarget", { targetId });
    r.close();
  }
});
test("restart: tabs and logins stay, session cookies too", async () => {
  assert.equal((await hb("restart")).code, 0);
  await sleep(1200);
  assert.equal(await evalIn("a", H1), "Hello alice");
  assert.equal(await evalIn("b", H1), "Hello bob");
  assert.equal(fs.existsSync(path.join(HOME, "sessions.json")), false);
  await hb("stop");
  assert.equal(B.pid(), 0);
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(HOME, "sessions.json")).mode & 0o777, 0o600);
  const u = await hb("ui");
  assert.equal(u.code, 0, u.out);
  await sleep(1000);
  assert.equal((await R.send(acct("b"), "/api/notes/2")).status, 200);
  await R.done();
});
test("starting right after stopping: Brave stays under control", async () => {
  await ask("quit");
  await ask("start");
  await sleep(900);
  assert.equal((await ask("state", {}, { start: false }))?.running, true);
  assert.ok(B.pid());
  assert.equal(await evalIn("b", H1), "Hello bob");
  await ask("quit");
  const r = await hb("ui");
  assert.equal(r.code, 0, r.out);
  await sleep(900);
  assert.equal((await R.send(acct("b"), "/api/notes/2")).status, 200);
  await R.done();
});
test("a WebSocket the app refuses never opened, so it did not end either", async () => {
  const { lan } = await import("../lib/worker.mjs"),
    ends = [];
  lan.clear(); // then Brave refuses it twice: first as an address on the local network, then the app itself
  app.project.members.delete("alice");
  try {
    const r = await R.openStream(acct("a"), "/socket", { socket: true, onEnd: (why) => ends.push(why) });
    assert.match(r.error, /did not open/);
    await sleep(200);
    assert.deepEqual(ends, []);
  } finally {
    app.project.members.add("alice");
  }
});
test("proxy: scope only, with a restart, and closed when it goes away", async () => {
  const via = [],
    px = http.createServer((q, r) => {
      via.push(q.url);
      const u = new URL(q.url);
      q.pipe(
        http.request(
          { host: "127.0.0.1", port: u.port, path: u.pathname + u.search, method: q.method, headers: q.headers },
          (a) => {
            r.writeHead(a.statusCode, a.headers);
            a.pipe(r);
          },
        ),
      );
    });
  await new Promise((r) => px.listen(0, "127.0.0.1", r));
  S.create("fake", ["a"], { domains: ["fake.test", "0.0.0.0"] }); // an address of this computer, in scope
  const r = await hb("proxy", `127.0.0.1:${px.address().port}`);
  assert.equal(r.code, 0, r.out);
  await sleep(600);
  const n = via.length;
  assert.equal((await R.send(acct("a"), "/api/notes/1")).status, 200);
  assert.ok(via.length > n);
  assert.ok(
    via.every((u) => u.includes("fake.test")),
    via.join(),
  );
  assert.equal((await R.send(acct("a"), "/api/invoices/1", { anon: true })).status, 401);
  assert.ok(via.length > n + 1);
  // A connected tool cannot pick another proxy, and cannot reach the debugging port through this one.
  const c = await R.connect(acct("a"));
  try {
    const { browserContextId } = await c.send("Target.createBrowserContext", { proxyServer: "direct://" }),
      { targetId } = await c.send("Target.createTarget", { url: "about:blank", browserContextId }),
      { sessionId } = await c.send("Target.attachToTarget", { targetId, flatten: true }),
      before = via.length,
      debug = /--remote-debugging-port=(\d+)/.exec(findBraveProcess(B.PROFILE).command)[1];
    await c.send("Page.navigate", { url: `${url}/api/always` }, sessionId);
    assert.ok(via.length > before);
    const own = await c.send("Target.createTarget", { url: "about:blank" }),
      tab = (await c.send("Target.attachToTarget", { targetId: own.targetId, flatten: true })).sessionId;
    assert.match((await c.send("Page.navigate", { url: `http://0.0.0.0:${debug}/json/list` }, tab)).errorText || "", /ERR_/);
    await c.send("Target.closeTarget", { targetId: own.targetId });
    for (const h of ["127.0.0.1", "0.0.0.0", "localhost"])
      assert.match(
        (await c.send("Page.navigate", { url: `http://${h}:${debug}/json/list` }, sessionId)).errorText || "",
        /ERR_/,
        h,
      );
    assert.ok(!via.some((u) => u.includes(debug)), via.join());
  } finally {
    c.close();
  }
  px.closeAllConnections();
  px.close();
  const seen = app.seen.length;
  assert.ok((await R.send(acct("a"), "/api/notes/1")).error);
  assert.equal(app.seen.length, seen, "without the proxy nothing may go direct");
  await R.done();
  assert.equal((await hb("proxy", "off")).code, 0);
});
test("remove: gone from Brave, and a new account with the same name starts empty", async () => {
  assert.match((await hb("rm", "fake/a")).out, /--yes/);
  const r = await hb("rm", "fake/a", "--yes");
  assert.equal(r.code, 0, r.out);
  assert.throws(() => acct("a"), /does not exist/);
  await ask("create", { program: "fake" });
  await ask("open", { ref: "fake/a" });
  await sleep(500);
  assert.equal(await evalIn("a", H1), "Hello nobody");
  assert.equal(await evalIn("b", H1), "Hello bob");
});
