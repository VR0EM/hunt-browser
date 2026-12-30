// hb run <program> record <owner> <other> [...] [--for 60] [--anon] [--auth] [--max 200] [--session /api/me]
// You (or an agent) click through the owner's app. Then everything it asked meanwhile is repeated as the others.
const SECONDS = 3600; // nobody means to record longer than this

export default async function (api) {
  const { accounts, flags, print, fail } = api,
    seconds = Number(flags.for);
  if (flags.for !== undefined && !(seconds > 0 && seconds <= SECONDS)) fail(`Write --for with seconds, at most ${SECONDS}`);
  if (!flags.for && !process.stdin.isTTY) fail("Say how many seconds to record, for example: --for 60");
  await api.watching(accounts, { keep: 5000 }, async (watchers, code) => {
    const ctx = { ...api, watchers, code, kind: "record" };
    // Before the recording: it would be a pity to find out afterwards.
    const logins = await api.proveLogins(ctx),
      owner = accounts[0].label;
    print(
      `\nRecording ${owner}. Click through the app in that account${flags.for ? "" : ", and press Enter when you are done"}.`,
    );
    print("A line with - in front may change something, so that is not repeated.");
    const seen = await recorded(watchers[accounts[0].ref], seconds, { ...api, code });
    if (!seen.length) return print(`Nothing was recorded. Is a tab of the app open in ${owner}?`);
    print("\nRecording done. Now the same as the others:");
    if (api.repeatable(seen, code.kinds).length) {
      const run = await api.replay(ctx, seen, logins, 200);
      if (run.lost.length) process.exitCode = 2;
      return;
    }
    print("Nothing in it only reads, so nothing was repeated.");
    api.skipped(seen, code.kinds).forEach((l) => print(l));
  });
}

/** Shows what the app asks until the time is up or someone presses Enter. */
async function recorded(watcher, seconds, { print, record, title, repeatable, code }) {
  const from = Date.now(),
    shown = new Set();
  let done = false;
  const stop = () => (done = true);
  if (process.stdin.isTTY) process.stdin.once("data", stop).once("end", stop);
  const show = (seen) => {
    for (const r of seen) {
      const line = `${repeatable([r], code.kinds).length ? " " : "-"} ${r.method.padEnd(6)} ${title(r)}`;
      if (!shown.has(line)) print(line);
      shown.add(line);
    }
  };
  try {
    return await record(watcher, code, () => done || (seconds && Date.now() - from >= seconds * 1000), show);
  } finally {
    process.stdin.off("data", stop).off("end", stop).pause();
  }
}
