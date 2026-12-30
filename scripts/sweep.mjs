// hb run <program> sweep <owner> <other> [...] [--anon] [--auth] [--max 40] [--session /api/me]
// Reloads the owner's app, collects what it asks itself (GET and GraphQL queries), and repeats that as the others.
export default (api) =>
  api.watching(api.accounts, {}, async (watchers, code) => {
    const { accounts, print } = api,
      ctx = { ...api, watchers, code, kind: "sweep" };
    if (accounts.length < 2) throw new Error("Pick at least two: an owner and someone to compare with");
    const w = watchers[accounts[0].ref];
    await w.reload();
    await code.learn();
    const seen = [...w.requests],
      list = api.repeatable(seen, code.kinds);
    if (!list.length) {
      print(
        seen.length
          ? "The app made no requests in scope that only read."
          : "The app made no requests in scope. Is a tab of the app open?",
      );
      return api.skipped(seen, code.kinds).forEach((l) => print(l));
    }
    const run = await api.replay(ctx, seen, await api.proveLogins(ctx, list), 40);
    if (run.lost.length) process.exitCode = 2;
  });
