// hb run <program> sweep <owner> <other> [...] [--anon] [--auth] [--max 40]
// Reloads the owner's app, collects the GET requests it makes itself, and repeats those as the others.
export const help = "repeats every GET request of a's app as b, c, ...";
export default async function ({ accounts, flags, compare, Watcher, print, redact }) {
  // One watcher per account, so the login headers are fetched once instead of for every request.
  const watchers = Object.fromEntries(await Promise.all(accounts.map(async (a) => [a.ref, await Watcher.start(a)])));
  try {
    await sweep({ accounts, flags, compare, watchers, print, redact });
  } finally {
    Object.values(watchers).forEach((w) => w.stop());
  }
}
async function sweep({ accounts, flags, compare, watchers, print, redact }) {
  const w = watchers[accounts[0].ref];
  await w.reload();
  const list = [...new Set(w.requests.filter((r) => r.method === "GET").map((r) => r.url))];
  const max = Number(flags.max) || 40;
  if (!list.length) return print("The app made no GET requests in scope. Is a tab of the app open?");
  print(`${list.length} different requests${list.length > max ? `, testing the first ${max}` : ""}\n`);
  const hits = [];
  for (const url of list.slice(0, max)) {
    const r = await compare(accounts, url, { anon: !!flags.anon, auth: !!flags.auth, watchers });
    const leak = r.slice(1).filter((x) => x.verdict.leak);
    if (leak.length) hits.push(url);
    const u = new URL(url);
    print(
      `${leak.length ? "!" : " "} ${redact(u.pathname + u.search).slice(0, 90)}\n    ${r
        .slice(1)
        .map((x) => `${x.who}: ${x.verdict.text}`)
        .join("\n    ")}`,
    );
  }
  print(`\n${hits.length} to look at. First check whether that data is simply meant for everyone.`);
}
