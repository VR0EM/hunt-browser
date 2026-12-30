// Is everyone really logged in? Without that, "refused" proves nothing: a visitor without a login is refused as well.
import { loggedIn } from "./experiment.mjs";
import { graphql, reads } from "./graphql.mjs";
import { send as realSend } from "./request.mjs";
import { fail } from "./store.mjs";
import { json, nothing, ok, refusal } from "./verdict.mjs";

const TRIES = 6; // per list of addresses, so that a check stays small
/** Addresses that tell who you are. Those often answer with status 200 too when nobody is logged in. */
const ME = /\/(me|self|whoami|user|account|profile|session|viewer|current[-_]?user)\/?$/i;
const ME_QUERY = /^(get|fetch)?_?(me|self|whoami|user|account|profile|session|viewer|current_?user)(query)?$/i;
const isMe = (r) => (r.body == null ? ME.test(new URL(r.url).pathname) : ME_QUERY.test(graphql(r.body)?.name));
const request = (x) =>
  typeof x === "string" ? { url: x } : { method: x.method, url: x.url, ...(x.body ? { body: x.body } : {}) };
const key = (r) => `${r.url} ${r.body ?? ""}`;
/** GraphQL answers with status 200 when it refuses, or when there is nobody to tell about. */
const nobody = (r, x) => r.body != null && (refusal(json(x.body)) || nothing(json(x.body)));

/**
 * Looks for a request that works for an account and not without a login. First in `urls` (addresses, or requests of a Watcher that only
 * read), then in what the account's own app asks.
 * `kinds` = what the app's code says about stored GraphQL queries.
 * With `session` (an address) only that one counts. Returns who has no proof, and again() to repeat the check later.
 */
export async function checkLogins(accounts, { urls = [], watchers = {}, auth = false, session, kinds, send = realSend } = {}) {
  const proof = new Map(),
    visitors = new Map();
  const go = (a, { url, ...r }, more) => send(a, url, { ...r, kinds, ...more }).catch((e) => ({ error: e.message }));
  const visitor = async (r) => {
    if (!visitors.has(key(r))) visitors.set(key(r), await go(accounts[0], r, { anon: true }));
    return visitors.get(key(r));
  };
  const as = (a, r) => go(a, r, { auth, watcher: watchers[a.ref] });
  const left = () => accounts.filter((a) => !proof.has(a.ref));
  async function look(list, who) {
    const all = [...new Map(list.map(request).map((r) => [key(r), r])).values()],
      some = session ? all : all.sort((x, y) => isMe(y) - isMe(x)).slice(0, TRIES);
    for (const r of some) {
      const todo = who.filter((a) => !proof.has(a.ref));
      if (!todo.length) return;
      const anon = await visitor(r);
      if (session && anon.error && !anon.blocked) fail(`The session check got no answer without a login (${anon.error})`);
      // Two answers with status 200 can differ for any reason. That only counts for an address that is about the login.
      if (ok(anon) && !anon.redirected && !session && !isMe(r) && !nobody(r, anon)) continue;
      for (const a of todo) if (loggedIn(await as(a, r), anon)) proof.set(a.ref, r);
    }
  }
  await look(session ? [session] : urls, accounts);
  if (!session)
    for (const a of left()) {
      const w = watchers[a.ref];
      if (!w) continue;
      if (!w.requests.length) await w.reload();
      await w.code?.learn();
      await look(
        w.requests.filter((r) => ["GET", "POST"].includes(r.method) && reads(r.method, r.url, r.body, kinds)),
        [a],
      );
    }
  return {
    missing: left(),
    /** Who has lost the login since then? */
    async again() {
      const lost = [];
      for (const a of accounts) {
        const r = proof.get(a.ref);
        if (r && !loggedIn(await as(a, r), await visitor(r))) lost.push(a);
      }
      return lost;
    },
  };
}
