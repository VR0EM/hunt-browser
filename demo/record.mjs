// Records the videos on the website and in the README: the real tool, a real Brave and the fake app in this repo. Nothing is staged
// in an editor. Runs on a Linux build server (.github/workflows/record.yml), because it needs a screen of its own.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const OUT = path.resolve(process.argv[2] || "recording"),
  ROOT = path.join(import.meta.dirname, ".."),
  SCALE = 1.5,
  [W, H] = [1280, 800]; // the window, in CSS pixels
fs.mkdirSync(OUT, { recursive: true });
process.env.HUNT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "hb-demo-"));
process.env.HUNT_BRAVE_ARGS = JSON.stringify([
  `--force-device-scale-factor=${SCALE}`,
  `--window-size=${W},${H}`,
  "--window-position=0,0",
  "--force-dark-mode",
  "--password-store=basic",
]);
const S = await import("../lib/store.mjs"),
  B = await import("../lib/brave.mjs"),
  { Cdp, sleep } = await import("../lib/cdp.mjs"),
  { ask } = await import("../lib/client.mjs"),
  { findBraveProcess } = await import("../lib/platform.mjs"),
  { start } = await import("../test/fixture.mjs");

const app = await start({ port: 4180 }),
  site = "http://acme.localhost:4180";
app.project.text = "Kick-off is on Monday.";
S.setMail("you@example.com");
S.setSetting("debloat", true);
S.create("acme", ["a", "b", "c"], { url: `${site}/board`, domains: ["acme.localhost"] });
for (const [l, role] of Object.entries({ a: "owner", b: "member", c: "member" })) S.update(`acme/${l}`, { role });

// Brave would offer to save the password, right on top of the sidebar.
fs.mkdirSync(path.join(B.PROFILE, "Default"), { recursive: true });
fs.writeFileSync(path.join(B.PROFILE, "Default", "Preferences"), JSON.stringify({ credentials_enable_service: false }));

// ---- the human: a real mouse and keyboard ----
const x11 = (...a) => execFileSync("xdotool", a.map(String));
let at = [640, 520];
async function moveTo(x, y) {
  const [x0, y0] = at,
    steps = Math.max(14, Math.round(Math.hypot(x - x0, y - y0) / 14));
  for (let i = 1; i <= steps; i++) {
    const t = i / steps,
      e = t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2;
    x11("mousemove", Math.round((x0 + (x - x0) * e) * SCALE), Math.round((y0 + (y - y0) * e) * SCALE));
    await sleep(14);
  }
  at = [x, y];
}
const click = async () => {
  await sleep(180);
  x11("click", 1);
};
const type = (text) => x11("type", "--delay", 55, text);
let cdp;
async function connect() {
  const p = /--remote-debugging-port=(\d+)/.exec(findBraveProcess(B.PROFILE).command)[1];
  cdp = await Cdp.connect((await (await fetch(`http://127.0.0.1:${p}/json/version`)).json()).webSocketDebuggerUrl);
}
/** The middle of an element on the screen. The sidebar is at the right, a page at the left; both end at the bottom of the window. */
async function find(where, code) {
  for (let i = 0; i < 80; i++) {
    for (const t of (await cdp.send("Target.getTargets", { filter: [{}] })).targetInfos.filter(
      (x) => x.type !== "tab" && where(x),
    )) {
      const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: t.targetId, flatten: true });
      const { result } = await cdp.send(
        "Runtime.evaluate",
        {
          expression: `(()=>{const e=${code};if(!e||document.visibilityState!=="visible")return null;const r=e.getBoundingClientRect();return[r.x+r.width/2,r.y+r.height/2,innerWidth,innerHeight]})()`,
          returnByValue: true,
        },
        sessionId,
      );
      await cdp.send("Target.detachFromTarget", { sessionId });
      if (result.value) {
        const [x, y, w, h] = result.value,
          side = t.url.startsWith("chrome-extension:");
        return [side ? W - w + x : x, H - h + y];
      }
    }
    await sleep(100);
  }
  throw new Error(`Not on the screen: ${code}`);
}
const inSidebar = (code) => find((t) => t.url.endsWith("/side.html"), code),
  inPage = (code) => find((t) => t.type === "page" && t.url.startsWith(site), code);
const go = async (spot) => {
  await moveTo(...(await spot));
  await click();
};

// ---- the agent: hb commands, exactly as shown ----
let cues, fronts, t0;
const now = () => (Date.now() - t0) / 1000;
const cue = (who, text) => cues.push({ at: +now().toFixed(2), who, text });
/** The website lights up in the color of the account whose tab is in front. */
const front = (l) => fronts.push({ at: +now().toFixed(2), account: l });
const shell = (args) =>
  new Promise((done) => {
    const p = spawn(process.execPath, [path.join(ROOT, "hb.mjs"), ...args], { cwd: ROOT, env: process.env });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => done({ code, out }));
  });
const hb = async (...args) => {
  cue("agent", `hb ${args.map((a) => (/^[\w./:-]+$/.test(a) ? a : `"${a}"`)).join(" ")}`);
  const r = await shell(args);
  if (r.code) throw new Error(`hb ${args.join(" ")}: ${r.out}`);
  if (args[0] === "front") front(args[1].at(-1));
  return r.out;
};
async function scene(name, play) {
  cues = [];
  fronts = [{ at: 0, account: "a" }];
  const rec = spawn(
    "ffmpeg",
    ["-y", "-loglevel", "error", "-f", "x11grab", "-framerate", 30, "-video_size", `${W * SCALE}x${H * SCALE}`, "-draw_mouse", 1]
      .concat(["-i", process.env.DISPLAY, "-c:v", "libx264rgb", "-preset", "ultrafast", "-qp", 0, path.join(OUT, `${name}.mkv`)])
      .map(String),
    { stdio: ["pipe", "inherit", "inherit"] },
  );
  const ended = new Promise((r) => rec.on("close", r));
  for (let i = 0; i < 100 && !(fs.statSync(path.join(OUT, `${name}.mkv`), { throwIfNoEntry: false })?.size > 0); i++)
    await sleep(50);
  t0 = Date.now();
  try {
    await play();
  } finally {
    const seconds = now();
    rec.stdin.write("q");
    await ended;
    // The recording starts a little before the scene does; both end together.
    const length = execFileSync("ffprobe", [
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "csv=p=0",
        path.join(OUT, `${name}.mkv`),
      ]),
      skip = Math.max(0, Number(length) - seconds);
    fs.writeFileSync(
      path.join(OUT, `${name}.json`),
      JSON.stringify({ skip: +skip.toFixed(2), seconds: +seconds.toFixed(2), cues, fronts }),
    );
  }
}

try {
  for (const l of ["a", "b"]) {
    await ask("open", { ref: `acme/${l}`, url: `${site}/login?user=${l}&board` });
    S.update(`acme/${l}`, { ready: true });
    await shell(["pw", `acme/${l}`, "snapshot"]); // the first connection takes a moment
  }
  await shell(["front", "acme/a"]);
  await connect();
  x11("mousemove", at[0] * SCALE, at[1] * SCALE);
  await inSidebar("document.querySelectorAll('#accounts .row')[2]");
  await sleep(2500);
  execFileSync("import", ["-window", "root", path.join(OUT, "start.png")]);

  await scene("login", async () => {
    cue("you", "Click account c. It opens in its own container, and the agent is paused.");
    await sleep(900);
    await go(inSidebar("document.querySelectorAll('#accounts .row')[2]"));
    const email = await inPage("document.querySelector('#email')");
    front("c");
    await sleep(900);
    cue("you", "Log in yourself. The agent cannot see or do anything now.");
    await moveTo(...email);
    await click();
    type("you+acme-c@example.com");
    await sleep(250);
    x11("key", "Tab");
    type("correct horse");
    await sleep(300);
    await go(inPage("document.querySelector('form button')"));
    await inPage("document.querySelector('#members li')");
    await sleep(700);
    cue("you", "Click Done logging in. Only now can the agent continue.");
    await go(inSidebar("document.querySelector('#control.main')"));
    await sleep(1800);
  });
  await shell(["pw", "acme/c", "snapshot"]);
  await shell(["front", "acme/a"]);
  await moveTo(1100, 560);
  await sleep(3000);

  await scene("agent", async () => {
    await sleep(500);
    const diff = await hb("diff", "acme", "a", "b", "GET", "/api/invoices/1"),
      verdict = /! (.+)/.exec(diff)[1].trim();
    fs.writeFileSync(path.join(OUT, "diff.txt"), diff);
    await inPage("document.title==='Acme (Alice)'&&document.body"); // the comparison left this tab in front
    cue("result", `Invoice 1 belongs to A. B ${verdict.replace(/ a$/, " A")}.`);
    await sleep(3000);
    await hb("pw", "acme/a", "fill", "getByLabel('Note')", "Homepage copy is approved.");
    await sleep(500);
    await hb("pw", "acme/a", "click", "getByRole('button', { name: 'Save' })");
    await sleep(1300);
    await hb("front", "acme/b");
    await sleep(600);
    cue("result", "B sees the new note, live.");
    await sleep(2400);
  });
  await shell(["front", "acme/a"]);
  await sleep(3000);

  await scene("bug", async () => {
    await sleep(500);
    await hb("pw", "acme/a", "click", "getByRole('button', { name: 'Remove Carol' })");
    await sleep(1500);
    await hb("pw", "acme/a", "fill", "getByLabel('Note')", "Launch moves to Friday. Keep this internal.");
    await sleep(300);
    await hb("pw", "acme/a", "click", "getByRole('button', { name: 'Save' })");
    await sleep(1300);
    await hb("front", "acme/c");
    await sleep(700);
    cue("result", "Carol was removed, but her open tab still shows the new note.");
    await sleep(3200);
  });

  // A sharp picture of the sidebar during a login.
  await shell(["login", "acme/c"]);
  await inSidebar("document.querySelector('#control.main')");
  const panel = (await cdp.send("Target.getTargets", { filter: [{}] })).targetInfos.find(
      (t) => t.type !== "tab" && t.url.endsWith("/side.html"),
    ),
    { sessionId } = await cdp.send("Target.attachToTarget", { targetId: panel.targetId, flatten: true });
  await cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { width: 380, height: 300, deviceScaleFactor: 3, mobile: false },
    sessionId,
  );
  await sleep(800);
  const shot = await cdp.send("Page.captureScreenshot", { format: "png" }, sessionId);
  fs.writeFileSync(path.join(OUT, "sidebar.png"), Buffer.from(shot.data, "base64"));
  await cdp.send("Emulation.clearDeviceMetricsOverride", {}, sessionId);
  await sleep(500);
  await go(inSidebar("document.querySelector('#control.main')"));
  await sleep(1500);

  // The same bug as an experiment, and once more with the bug fixed.
  S.create("demo", ["a", "c"], { url: app.url, domains: ["127.0.0.1"] });
  for (const l of ["a", "c"]) {
    await ask("open", { ref: `demo/${l}`, url: `${app.url}/login?user=${l}` });
    S.update(`demo/${l}`, { ready: true });
  }
  app.project.members.add("carol");
  for (const [name, leaky] of [
    ["found", true],
    ["fixed", false],
  ]) {
    app.leaky = leaky;
    const r = await shell(["experiment", "examples/access-removed.mjs", "--go", "--out", path.join(OUT, name)]);
    fs.writeFileSync(path.join(OUT, `${name}.txt`), r.out);
    console.log(r.out);
  }
} catch (e) {
  execFileSync("import", ["-window", "root", path.join(OUT, "failed.png")]);
  throw e;
} finally {
  cdp?.close();
  await shell(["stop"]);
  app.stop();
}
const read = (f) => JSON.parse(fs.readFileSync(path.join(OUT, f), "utf8"));
const events = (name) => {
  const { timeline } = read(`${name}/timeline.json`),
    t = timeline[0].at;
  return timeline
    .filter((e) => e.kind !== "cleanup")
    .map(({ at, as, action, result, ok, received }) => ({ ms: at - t, as, action, result, ok, received }));
};
fs.writeFileSync(
  path.join(OUT, "demo.json"),
  JSON.stringify({
    clips: Object.fromEntries(["login", "agent", "bug"].map((n) => [n, read(`${n}.json`)])),
    diff: fs.readFileSync(path.join(OUT, "diff.txt"), "utf8"),
    runs: { found: events("found"), fixed: events("fixed") },
  }),
);
process.exit();
