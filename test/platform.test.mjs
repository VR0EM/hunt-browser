import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { braveBinary, findBravePid, findBraveProcess, launchBrave, parseBraveProcess, setMode } from "../lib/platform.mjs";

const MAC_BIN = "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser";
const has = (...paths) => {
  const set = new Set(paths);
  return (p) => set.has(p);
};

test("braveBinary: HUNT_BRAVE wins on every platform and does not fall back when missing", () => {
  for (const platform of ["darwin", "linux", "win32"]) {
    assert.equal(
      braveBinary({ platform, env: { HUNT_BRAVE: "/custom/brave" }, exists: has("/custom/brave", MAC_BIN) }),
      "/custom/brave",
      platform,
    );
    assert.equal(braveBinary({ platform, env: { HUNT_BRAVE: "/missing/brave" }, exists: has(MAC_BIN) }), null, platform);
  }
});

test("braveBinary: macOS, Linux and Windows default locations", () => {
  assert.equal(braveBinary({ platform: "darwin", env: {}, exists: has(MAC_BIN) }), MAC_BIN);
  assert.equal(braveBinary({ platform: "darwin", env: {}, exists: has() }), null);

  assert.equal(
    braveBinary({ platform: "linux", env: {}, exists: has("/usr/bin/brave-browser", "/opt/brave.com/brave/brave") }),
    "/opt/brave.com/brave/brave",
  );
  assert.equal(
    braveBinary({ platform: "linux", env: {}, exists: has("/usr/bin/brave", "/usr/bin/brave-browser-stable") }),
    "/usr/bin/brave-browser-stable",
  );
  assert.equal(braveBinary({ platform: "linux", env: {}, exists: has("/usr/bin/brave-browser") }), "/usr/bin/brave-browser");
  assert.equal(braveBinary({ platform: "linux", env: {}, exists: has("/usr/bin/brave") }), "/usr/bin/brave");
  assert.equal(braveBinary({ platform: "linux", env: {}, exists: has() }), null);

  const winEnv = {
    ProgramFiles: "C:\\Program Files",
    "ProgramFiles(x86)": "C:\\Program Files (x86)",
    LOCALAPPDATA: "C:\\Users\\First Last\\AppData\\Local",
  };
  const pf = "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe";
  const pf86 = "C:\\Program Files (x86)\\BraveSoftware\\Brave-Browser\\Application\\brave.exe";
  const local = "C:\\Users\\First Last\\AppData\\Local\\BraveSoftware\\Brave-Browser\\Application\\brave.exe";
  assert.equal(braveBinary({ platform: "win32", env: winEnv, exists: has(pf, pf86, local) }), pf);
  assert.equal(braveBinary({ platform: "win32", env: winEnv, exists: has(pf86, local) }), pf86);
  assert.equal(braveBinary({ platform: "win32", env: winEnv, exists: has(local) }), local);
  assert.equal(braveBinary({ platform: "win32", env: { LOCALAPPDATA: winEnv.LOCALAPPDATA }, exists: has(local) }), local);
  assert.equal(braveBinary({ platform: "win32", env: winEnv, exists: has() }), null);
  assert.equal(braveBinary({ platform: "freebsd", env: {}, exists: () => true }), null);
});

test("parseBraveProcess: macOS requires binary match and exact profile", () => {
  const profile = "/Users/alice/.hunt-browser/brave";
  const ps = [
    `  100 open -na Brave Browser --args --user-data-dir=${profile}`,
    `  101 ${MAC_BIN} --type=renderer --user-data-dir=${profile}`,
    `  102 ${MAC_BIN} --user-data-dir=${profile} --container=acme/a http://127.0.0.1/blank`,
    `  103 ${MAC_BIN} --user-data-dir=${profile}2 --remote-debugging-port=9001`,
    `  104 ${MAC_BIN} --user-data-dir=${profile}/sub --remote-debugging-port=9002`,
    `  105 ${MAC_BIN} --user-data-dir=${profile} --remote-debugging-port=9222`,
  ].join("\n");
  assert.deepEqual(parseBraveProcess(ps, profile, { platform: "darwin" }), {
    pid: 105,
    command: `${MAC_BIN} --user-data-dir=${profile} --remote-debugging-port=9222`,
  });
  // Exact match at end of line and with custom HUNT_BRAVE binary.
  const custom = `/opt/custom/brave --user-data-dir=${profile}`;
  assert.equal(parseBraveProcess(`  200 ${custom}`, profile, { platform: "darwin" }), null);
  assert.deepEqual(parseBraveProcess(`  200 ${custom}`, profile, { platform: "darwin", binary: "/opt/custom/brave" }), {
    pid: 200,
    command: custom,
  });
});

test("parseBraveProcess: Linux does not require binary path match (wrapper script)", () => {
  const profile = "/home/alice/.hunt-browser/brave";
  const ps = [
    `  300 /opt/brave.com/brave/brave --type=gpu-process --user-data-dir=${profile}`,
    `  301 /opt/brave.com/brave/brave --user-data-dir=${profile} --container=acme/a http://127.0.0.1/blank`,
    `  302 /opt/brave.com/brave/brave --user-data-dir=${profile}2 --remote-debugging-port=9001`,
    `  303 /usr/lib/brave-browser/brave --user-data-dir=${profile} --remote-debugging-port=9333`,
  ].join("\n");
  assert.deepEqual(parseBraveProcess(ps, profile, { platform: "linux", binary: "/usr/bin/brave-browser" }), {
    pid: 303,
    command: `/usr/lib/brave-browser/brave --user-data-dir=${profile} --remote-debugging-port=9333`,
  });
  assert.equal(
    parseBraveProcess(`  302 /opt/brave.com/brave/brave --user-data-dir=${profile}2`, profile, { platform: "linux" }),
    null,
  );
});

test("parseBraveProcess: Windows JSON handles zero, one, several, spaces, quotes and brave vs brave2", () => {
  const profile = "C:\\Users\\First Last\\.hunt-browser\\brave";
  const exe = '"C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe"';

  // Zero results (empty, whitespace, null).
  for (const empty of ["", "  \r\n", "null"])
    assert.equal(parseBraveProcess(empty, profile, { platform: "win32" }), null, JSON.stringify(empty));

  // Single result: PowerShell emits an object, not an array.
  const one = JSON.stringify({
    ProcessId: 401,
    CommandLine: `${exe} "--user-data-dir=${profile}" --remote-debugging-port=9444`,
  });
  assert.deepEqual(parseBraveProcess(`\uFEFF${one}\r\n`, profile, { platform: "win32" }), {
    pid: 401,
    command: `${exe} "--user-data-dir=${profile}" --remote-debugging-port=9444`,
  });

  // Value-only quoting also works.
  const valQuoted = JSON.stringify({
    ProcessId: 402,
    CommandLine: `${exe} --user-data-dir="${profile}" --remote-debugging-port=9445`,
  });
  assert.equal(parseBraveProcess(valQuoted, profile, { platform: "win32" })?.pid, 402);

  // Several results: skips child processes, container launches, null CommandLine, brave2 and "brave 2".
  const many = JSON.stringify([
    { ProcessId: 500, CommandLine: null },
    { ProcessId: 501, CommandLine: `${exe} --type=renderer "--user-data-dir=${profile}"` },
    { ProcessId: 502, CommandLine: `${exe} "--user-data-dir=${profile}" --container=acme/a http://127.0.0.1/blank` },
    { ProcessId: 503, CommandLine: `${exe} "--user-data-dir=${profile}2" --remote-debugging-port=9001` },
    { ProcessId: 504, CommandLine: `${exe} "--user-data-dir=${profile} 2" --remote-debugging-port=9002` },
    { ProcessId: 505, CommandLine: `${exe} --no-first-run` },
    { ProcessId: 506, CommandLine: `${exe} "--user-data-dir=${profile.toLowerCase()}" --remote-debugging-port=9555` },
  ]);
  assert.deepEqual(parseBraveProcess(many, profile, { platform: "win32" }), {
    pid: 506,
    command: `${exe} "--user-data-dir=${profile.toLowerCase()}" --remote-debugging-port=9555`,
  });

  // Unquoted path without spaces: brave must not match brave2.
  const plain = "C:\\Users\\alice\\.hunt-browser\\brave";
  const plainList = JSON.stringify([
    { ProcessId: 601, CommandLine: `${exe} --user-data-dir=${plain}2 --no-first-run` },
    { ProcessId: 602, CommandLine: `${exe} --user-data-dir=${plain}` },
  ]);
  assert.equal(parseBraveProcess(plainList, plain, { platform: "win32" })?.pid, 602);
});

test("findBraveProcess and findBravePid: invokes the right command per platform and returns 0 when absent", () => {
  const calls = [];
  const fakeExec = (out) => (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return out;
  };

  const macProfile = "/Users/a/.hunt-browser/brave";
  assert.equal(
    findBravePid(macProfile, {
      platform: "darwin",
      env: {},
      execFileSync: fakeExec(` 701 ${MAC_BIN} --user-data-dir=${macProfile}\n`),
    }),
    701,
  );
  assert.equal(calls.at(-1).cmd, "ps");
  assert.deepEqual(calls.at(-1).args, ["-axww", "-o", "pid=,command="]);

  const linuxProfile = "/home/a/.hunt-browser/brave";
  assert.equal(findBravePid(linuxProfile, { platform: "linux", env: {}, execFileSync: fakeExec("") }), 0);
  assert.equal(calls.at(-1).cmd, "ps");
  assert.deepEqual(calls.at(-1).args, ["-eww", "-o", "pid=,args="]);

  const winProfile = "C:\\Users\\First Last\\.hunt-browser\\brave";
  const winJson = JSON.stringify({
    ProcessId: 808,
    CommandLine: `"C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe" "--user-data-dir=${winProfile}" --remote-debugging-port=9666`,
  });
  const proc = findBraveProcess(winProfile, { platform: "win32", env: {}, execFileSync: fakeExec(winJson) });
  assert.equal(proc?.pid, 808);
  assert.match(proc?.command || "", /--remote-debugging-port=9666/);
  assert.equal(calls.at(-1).cmd, "powershell.exe");
  assert.deepEqual(calls.at(-1).args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-Command"]);
  assert.match(calls.at(-1).args[3], /Get-CimInstance Win32_Process/);
  assert.match(calls.at(-1).args[3], /brave\.exe/);
  assert.match(calls.at(-1).args[3], /ConvertTo-Json/);
  assert.equal(calls.at(-1).opts.windowsHide, true);
});

test("launchBrave: macOS uses open unless HUNT_BRAVE is set; Linux and Windows spawn detached", async () => {
  const fakeSpawn = (event, payload) => {
    const seen = [];
    const fn = (bin, args, opts) => {
      const child = new EventEmitter();
      child.unrefCalled = false;
      child.unref = () => {
        child.unrefCalled = true;
      };
      seen.push({ bin, args, opts, child });
      queueMicrotask(() => child.emit(event, payload));
      return child;
    };
    return { fn, seen };
  };

  // macOS default: open -na "/Applications/Brave Browser.app" --args ...
  const opened = [];
  await launchBrave(MAC_BIN, ["--user-data-dir=/x"], {
    platform: "darwin",
    env: {},
    execFileSync: (cmd, args) => opened.push({ cmd, args }),
    spawn: () => assert.fail("spawn should not be called on macOS without HUNT_BRAVE"),
  });
  assert.deepEqual(opened, [{ cmd: "open", args: ["-na", "/Applications/Brave Browser.app", "--args", "--user-data-dir=/x"] }]);

  // macOS with HUNT_BRAVE: spawns the binary directly.
  const macCustom = fakeSpawn("spawn");
  await launchBrave("/custom/brave", ["--no-first-run"], {
    platform: "darwin",
    env: { HUNT_BRAVE: "/custom/brave" },
    execFileSync: () => assert.fail("open should not be called when HUNT_BRAVE is set"),
    spawn: macCustom.fn,
  });
  assert.equal(macCustom.seen[0].bin, "/custom/brave");
  assert.deepEqual(macCustom.seen[0].opts, { stdio: "ignore", detached: true });
  assert.equal(macCustom.seen[0].child.unrefCalled, true);

  // Linux and Windows: spawn detached, stdio ignore, unref.
  for (const [platform, bin] of [
    ["linux", "/opt/brave.com/brave/brave"],
    ["win32", "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe"],
  ]) {
    const s = fakeSpawn("spawn");
    await launchBrave(bin, ["--user-data-dir=/p"], { platform, env: {}, spawn: s.fn });
    assert.equal(s.seen[0].bin, bin, platform);
    assert.deepEqual(s.seen[0].args, ["--user-data-dir=/p"], platform);
    assert.deepEqual(s.seen[0].opts, { stdio: "ignore", detached: true }, platform);
    assert.equal(s.seen[0].child.unrefCalled, true, platform);
  }

  // Spawn error event rejects cleanly instead of crashing.
  const broken = fakeSpawn("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }));
  await assert.rejects(
    launchBrave("/no/such/brave", [], { platform: "linux", env: {}, spawn: broken.fn }),
    /Could not start Brave \(\/no\/such\/brave\): spawn ENOENT/,
  );

  // Real spawn error on a nonexistent binary also rejects cleanly without an uncaught exception.
  await assert.rejects(
    launchBrave("/nonexistent-hunt-browser-binary-xyz", [], { platform: "linux", env: {} }),
    /Could not start Brave/,
  );
});

test("setMode: calls chmodSync on POSIX and skips Windows", () => {
  const calls = [];
  const chmodSync = (p, m) => calls.push([p, m]);
  setMode("/tmp/ext", 0o700, { platform: "darwin", chmodSync });
  setMode("/tmp/ext", 0o700, { platform: "linux", chmodSync });
  setMode("C:\\tmp\\ext", 0o700, { platform: "win32", chmodSync });
  assert.deepEqual(calls, [
    ["/tmp/ext", 0o700],
    ["/tmp/ext", 0o700],
  ]);
});

test("findBraveProcess: HUNT_BRAVE may be a link; macOS lists where it leads", { skip: process.platform === "win32" }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hb-link-"));
  try {
    const real = path.join(fs.realpathSync(dir), "Real Brave"),
      link = path.join(dir, "brave");
    fs.writeFileSync(real, "");
    fs.symlinkSync(real, link);
    const find = (command) =>
      findBraveProcess("/p", {
        platform: "darwin",
        env: { HUNT_BRAVE: link },
        execFileSync: () => `  42 ${command} --user-data-dir=/p --x`,
      })?.pid;
    assert.equal(find(real), 42);
    assert.equal(find(link), 42);
    assert.equal(find("/other/Brave"), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
