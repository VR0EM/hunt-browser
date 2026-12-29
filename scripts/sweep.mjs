// hb run <program> sweep <owner> <other> [...] [--anon] [--auth] [--max 40] [--session /api/me]
// Reloads the owner's app, collects the GET requests it makes itself, and repeats those as the others.
export default async function (api) {
  // One watcher per account, so the login headers are fetched once instead of for every request.
  const watchers = Object.fromEntries(await Promise.all(api.accounts.map(async (a) => [a.ref, await api.Watcher.start(a)])));
  try {
    await sweep({ ...api, watchers });
  } finally {
    Object.values(watchers).forEach((w) => w.stop());
  }
}
const and = (list) => (list.length > 1 ? `${list.slice(0, -1).join(", ")} and ${list.at(-1)}` : list[0]);

async function sweep({ program, accounts, flags, checkLogins, compare, sign, watchers, print, redact }) {
  if (accounts.length < 2) throw new Error("Pick at least two: an owner and someone to compare with");
  const w = watchers[accounts[0].ref];
  await w.reload();
  const seen = [...w.requests],
    list = [...new Set(seen.filter((r) => r.method === "GET").map((r) => r.url))],
    max = Number(flags.max) || 40,
    auth = !!flags.auth;
  const notTested = () => skipped(seen, redact).forEach((l) => print(l));
  if (!list.length) {
    print(
      seen.length ? "The app made no GET requests in scope." : "The app made no requests in scope. Is a tab of the app open?",
    );
    return notTested();
  }

  const session = flags.session && new URL(flags.session.replace(/^GET /i, ""), program.url || undefined).href;
  const logins = await checkLogins(accounts, { urls: list, watchers, auth, session });
  if (logins.missing.length) {
    const who = and(logins.missing.map((a) => a.label)),
      headers = !auth && accounts.some((a) => watchers[a.ref].requests.some((r) => r.auth.length));
    throw new Error(
      `Nothing was compared: no request showed that ${who} ${logins.missing.length > 1 ? "are" : "is"} logged in, so "refused" would prove nothing.\n` +
        (headers ? "- The app sends login headers of its own. Add --auth to use them.\n" : "") +
        logins.missing.map((a) => `- Log in with: hb login ${a.ref}\n`).join("") +
        "- Already logged in? Keep a tab of the app open there, or name an address that needs a login: --session /api/me",
    );
  }
  print(`${and(accounts.map((a) => a.label))} are logged in`);
  print(`${list.length} different requests${list.length > max ? `, testing the first ${max}` : ""}\n`);

  const count = { "!": 0, "?": 0, "=": 0, " ": 0 };
  for (const url of list.slice(0, max)) {
    const r = await compare(accounts, url, { anon: !!flags.anon, auth, watchers });
    const signs = r.slice(1).map((x) => sign(x.verdict)),
      worst = ["!", "?", "="].find((s) => signs.includes(s)) || " ";
    count[worst]++;
    const u = new URL(url);
    print(
      `${worst} ${redact(u.pathname + u.search).slice(0, 90)}\n    ${r
        .slice(1)
        .map((x) => `${x.who}: ${x.verdict.text}`)
        .join("\n    ")}`,
    );
  }
  print(`\n! ${count["!"]} with data of ${accounts[0].label}. First check whether that data is simply meant for everyone.`);
  print(`? ${count["?"]} with a part of it, or something that looks like it. Compare those by hand with: hb diff`);
  if (flags.anon) print(`= ${count["="]} that you also get without a login: meant for everyone, or open to everyone by mistake.`);
  else print("Add --anon to see which of these you also get without a login.");
  if (list.length > max) print(`\nNot tested: ${list.length - max} more GET requests. Add --max ${list.length} for all of them.`);
  notTested();

  const lost = await logins.again();
  if (!lost.length) return;
  const who = and(lost.map((a) => a.label));
  print(`\nNOT RELIABLE: ${who} lost the login during this sweep, so "refused" proves nothing. Log in again and repeat it.`);
  process.exitCode = 2;
}

/** The requests that a sweep does not repeat, because they may change something. As lines of text. */
export function skipped(requests, redact = (s) => s, most = 10) {
  const groups = new Map();
  for (const r of requests) {
    if (r.method === "GET") continue;
    const u = new URL(r.url),
      k = `${r.method} ${redact(u.pathname)}`.slice(0, 90);
    if (!groups.has(k)) groups.set(k, { n: 0, ops: new Set() });
    const g = groups.get(k);
    g.n++;
    if (r.op) g.ops.add(r.op.replace(/[^\w.-]/g, "")); // comes from the app, so no surprises in the terminal
  }
  if (!groups.size) return [];
  const total = [...groups.values()].reduce((t, g) => t + g.n, 0),
    lines = [
      `\nNot tested: ${total} other request${total > 1 ? "s" : ""}, because a sweep only repeats GET. Check these by hand:`,
    ];
  for (const [k, g] of [...groups].slice(0, most)) {
    const ops = [...g.ops];
    lines.push(
      `  ${k}${g.n > 1 ? `  ${g.n}x` : ""}${ops.length ? `  (${ops.slice(0, 8).join(", ")}${ops.length > 8 ? `, and ${ops.length - 8} more` : ""})` : ""}`,
    );
  }
  if (groups.size > most) lines.push(`  and ${groups.size - most} more addresses`);
  return lines;
}
