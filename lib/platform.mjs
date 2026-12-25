// Platform-specific pieces (macOS, Linux, Windows): locating Brave, finding its main process and launching it.
// Every function accepts platform/env/fs/process hooks with defaults so it can be unit tested on any OS.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const MAC_APP = "Brave Browser";
const MAC_BUNDLE = `/Applications/${MAC_APP}.app`,
  MAC_BIN = `${MAC_BUNDLE}/Contents/MacOS/${MAC_APP}`;
const LINUX_BINS = ["/opt/brave.com/brave/brave", "/usr/bin/brave-browser", "/usr/bin/brave-browser-stable", "/usr/bin/brave"];
const WIN_REL = ["BraveSoftware", "Brave-Browser", "Application", "brave.exe"];
// Single-quoted filter avoids double-quote escaping quirks between libuv and PowerShell.
const WIN_PS_CMD =
  "Get-CimInstance Win32_Process -Filter 'Name=''brave.exe''' | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress";

/** Path to the Brave binary, or null when missing. HUNT_BRAVE wins over default install paths. */
export function braveBinary({ platform = process.platform, env = process.env, exists = fs.existsSync } = {}) {
  if (env.HUNT_BRAVE) return exists(env.HUNT_BRAVE) ? env.HUNT_BRAVE : null;
  const candidates =
    platform === "darwin"
      ? [MAC_BIN]
      : platform === "linux"
        ? LINUX_BINS
        : platform === "win32"
          ? [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA]
              .filter(Boolean)
              .map((d) => path.win32.join(d, ...WIN_REL))
          : [];
  return candidates.find((p) => exists(p)) || null;
}

/** Splits a Windows CommandLine string into argv tokens (CommandLineToArgvW quoting rules). */
function splitWinArgs(cmd) {
  const args = [];
  let cur = "",
    inQuote = false,
    hasArg = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (ch === "\\") {
      let bs = 0;
      while (cmd[i + bs] === "\\") bs++;
      if (cmd[i + bs] === '"') {
        cur += "\\".repeat(Math.floor(bs / 2));
        if (bs % 2 === 1) {
          cur += '"';
          hasArg = true;
        } else inQuote = !inQuote;
        i += bs;
      } else {
        cur += "\\".repeat(bs);
        hasArg = true;
        i += bs - 1;
      }
    } else if (ch === '"') {
      inQuote = !inQuote;
      hasArg = true;
    } else if (!inQuote && /\s/.test(ch)) {
      if (hasArg) {
        args.push(cur);
        cur = "";
        hasArg = false;
      }
    } else {
      cur += ch;
      hasArg = true;
    }
  }
  if (hasArg) args.push(cur);
  return args;
}

/** Exact --user-data-dir match in a POSIX ps command line so /x/brave does not match /x/brave2. */
function hasPosixFlag(command, flag) {
  let i = command.indexOf(flag);
  while (i !== -1) {
    const beforeOk = i === 0 || /\s/.test(command[i - 1]);
    const afterOk = i + flag.length === command.length || /\s/.test(command[i + flag.length]);
    if (beforeOk && afterOk) return true;
    i = command.indexOf(flag, i + 1);
  }
  return false;
}

/** Parses ps output (macOS/Linux) or PowerShell JSON (Windows) to find the main Brave process for `profile`. */
export function parseBraveProcess(output, profile, { platform = process.platform, binary } = {}) {
  const text = String(output || "");
  if (platform === "win32") {
    const clean = text.replace(/^\uFEFF/, "").trim();
    if (!clean) return null;
    const parsed = JSON.parse(clean);
    const list = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
    const want = `--user-data-dir=${profile}`.toLowerCase();
    for (const item of list) {
      if (!Number.isInteger(item?.ProcessId) || item.ProcessId <= 0 || typeof item.CommandLine !== "string") continue;
      const args = splitWinArgs(item.CommandLine);
      if (args.some((a) => a.startsWith("--type=") || a.startsWith("--container="))) continue;
      if (args.some((a) => a.toLowerCase() === want)) return { pid: item.ProcessId, command: item.CommandLine };
    }
    return null;
  }
  const flag = `--user-data-dir=${profile}`;
  // On Linux /usr/bin/brave-browser is a wrapper script, so only macOS requires the binary path to match.
  const bin = platform === "darwin" ? [binary ?? MAC_BIN].flat() : null;
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const pid = parseInt(m[1], 10),
      command = m[2];
    if (command.includes("--type=") || command.includes("--container=")) continue;
    if (bin && !bin.some((b) => command.includes(b))) continue;
    if (hasPosixFlag(command, flag)) return { pid, command };
  }
  return null;
}

/** The path itself, and where it leads if it is a link: the process list shows the latter. */
function names(file) {
  try {
    return [file, fs.realpathSync(file)];
  } catch {
    return [file];
  }
}
/** Finds the running main Brave process ({ pid, command }) for `profile`, or null. */
export function findBraveProcess(
  profile,
  { platform = process.platform, env = process.env, execFileSync: execFn = execFileSync } = {},
) {
  if (platform === "win32") {
    const out = execFn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WIN_PS_CMD], {
      maxBuffer: 64e6,
      windowsHide: true,
      encoding: "utf8",
    });
    return parseBraveProcess(out, profile, { platform });
  }
  if (platform === "darwin" || platform === "linux") {
    const args = platform === "darwin" ? ["-axww", "-o", "pid=,command="] : ["-eww", "-o", "pid=,args="];
    const out = execFn("ps", args, { maxBuffer: 64e6, encoding: "utf8" });
    return parseBraveProcess(out, profile, { platform, binary: platform === "darwin" ? names(env.HUNT_BRAVE || MAC_BIN) : null });
  }
  return null;
}

/** Process id of our Brave window for `profile`, or 0. */
export function findBravePid(profile, opts) {
  return findBraveProcess(profile, opts)?.pid || 0;
}

/** Starts the Brave window. macOS keeps `open -na` unless HUNT_BRAVE is set; Linux and Windows spawn detached. */
export async function launchBrave(
  binary,
  args,
  { platform = process.platform, env = process.env, spawn: spawnFn = spawn, execFileSync: execFn = execFileSync } = {},
) {
  if (platform === "darwin" && !env.HUNT_BRAVE) {
    execFn("open", ["-na", MAC_BUNDLE, "--args", ...args]); // by path: right after installing, macOS does not know the name yet
    return;
  }
  const child = spawnFn(binary, args, { stdio: "ignore", detached: true });
  await new Promise((resolve, reject) => {
    const onError = (err) => reject(new Error(`Could not start Brave (${binary}): ${err.message}`, { cause: err }));
    child.once("error", onError);
    child.once("spawn", () => {
      child.off("error", onError);
      child.on("error", (err) => console.error(`Brave process error: ${err.message}`));
      child.unref();
      resolve();
    });
  });
}

/** Sets POSIX file permissions; no-op on Windows, where user folders use ACLs. */
export function setMode(target, mode, { platform = process.platform, chmodSync = fs.chmodSync } = {}) {
  if (platform !== "win32") chmodSync(target, mode);
}
