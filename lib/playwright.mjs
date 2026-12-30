// Drives an account with the Playwright CLI, through the connection that only sees that account.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ask, endpoint, info } from "./client.mjs";
import * as S from "./store.mjs";

const ROOT = path.join(import.meta.dirname, "..");

// Resolves @playwright/cli's JS entry from its package.json so we run it with node on every platform (avoiding .cmd on Windows).
function playwrightCli() {
  const dir = path.join(ROOT, "node_modules", "@playwright", "cli");
  try {
    const { bin } = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    const rel = typeof bin === "string" ? bin : bin?.["playwright-cli"];
    const entry = rel && path.resolve(dir, rel);
    return entry && fs.existsSync(entry) ? entry : null;
  } catch {
    return null;
  }
}

// These commands print cookies, tokens or login headers. Those do not belong in a chat or log.
const LEAKY = /^(cookie-(list|get)|(local|session)storage-(list|get)|state-save|request|request-headers|response-headers)$/;
/** Runs a program. With `quiet` you get back what it says instead of seeing it. */
const start = (args, { cwd, quiet, signal }) =>
  new Promise((r) => {
    const p = spawn(process.execPath, args, {
      cwd,
      stdio: quiet ? ["ignore", "pipe", "pipe"] : ["inherit", "pipe", "inherit"],
      timeout: 90000,
      windowsHide: quiet,
      signal,
    });
    let text = "";
    for (const s of [p.stdout, p.stderr].filter(Boolean))
      s.setEncoding("utf8").on("data", (d) => {
        text += d;
        if (!quiet) process.stdout.write(d);
      });
    p.on("error", (e) => r({ text: text || e.message, status: 1 }));
    p.on("close", (code) => r({ text, status: code ?? 1 }));
  });
const LEFTOVERS = 20_000_000; // bytes of page texts and console logs that Playwright may leave behind; the oldest go first
/**
 * Runs one Playwright CLI command in this account. With `quiet` nothing is printed. Gives back { text, status }.
 * `ai`: a separate link for our own AI tools. That one does not write down the page after every step and hardly waits: they look
 * themselves, once the app is ready (see Watcher.calm).
 */
export async function playwright(acct, args, { quiet = false, signal, ai = false } = {}) {
  S.automation(acct.program);
  if (LEAKY.test(args.find((x) => !x.startsWith("-")) || "") && process.env.HUNT_SHOW_SECRETS !== "1")
    S.fail(`That command prints cookies or tokens of ${acct.ref}. Use hb net or hb as. Really needed? Set HUNT_SHOW_SECRETS=1.`);
  const url = await endpoint(acct.ref);
  const st = await ask("state"),
    it = st.programs.flatMap((p) => p.accounts).find((a) => a.ref === acct.ref);
  if (!it.tabs) await ask("open", { ref: acct.ref });
  const cwd = path.join(S.HOME, "work", ...(ai ? ["ai"] : [])),
    cli = playwrightCli(),
    name = acct.ref.replace("/", "-") + (ai ? "-ai" : "");
  if (!cli) S.fail(`The Playwright CLI is missing. Run: npm --prefix "${ROOT}" ci --ignore-scripts`);
  fs.mkdirSync(path.join(cwd, ".playwright"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(cwd, ".playwright", "cli.config.json"),
    JSON.stringify({
      filePaths: "absolute",
      codegen: "none",
      outputMaxSize: LEFTOVERS,
      ...(ai ? { snapshot: { mode: "none" }, timeouts: { settle: 50 } } : {}),
      redactUrlParams: ["access_token", "id_token", "refresh_token", "token", "code", "state"],
    }),
  );
  const run = (a, silent) => start([cli, `-s=${name}`, ...a], { cwd, quiet: silent, signal });
  // After a pause or restart the old link is dead; then we attach again.
  const now = `${info().pid}:${st.epoch}`,
    mark = path.join(cwd, `${name}.attached`),
    known = (() => {
      try {
        return fs.readFileSync(mark, "utf8");
      } catch {
        return "";
      }
    })();
  if (known !== now) {
    await run(["detach"], true);
    const r = await run(["attach", `--cdp=${url}`], true);
    if (r.status) S.fail(`Playwright could not attach: ${r.text.replaceAll(url, "[address]").slice(0, 400)}`);
    fs.writeFileSync(mark, now, { mode: 0o600 });
  }
  const r = await run(args, quiet);
  // A step that did not work says so under a heading, and then the link is still good. Attaching again would give everything on the page a
  // new ref, and does not work while the page shows a message that has to be answered.
  if (r.status && (!/^### Error\b/m.test(r.text) || /has been closed|not open|disconnected|ECONN/i.test(r.text)))
    fs.rmSync(mark, { force: true });
  // It also ends with 0 when a click failed; then only the text says so.
  return { text: r.text, status: r.status || (/^\s*### Error\b/.test(r.text) ? 1 : 0) };
}
