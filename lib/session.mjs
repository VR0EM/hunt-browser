// Is everyone really logged in? Without that, "refused" proves nothing: a visitor without a login is refused as well.
import { loggedIn } from "./experiment.mjs";
import { send as realSend } from "./request.mjs";
import { fail } from "./store.mjs";
import { ok } from "./verdict.mjs";

const TRIES = 6; // per list of addresses, so that a check stays small
/** Addresses that tell who you are. Those often answer with status 200 too when nobody is logged in. */
const ME = /\/(me|self|whoami|user|account|profile|session|viewer|current[-_]?user)\/?$/i;
const isMe = (url) => ME.test(new URL(url).pathname);

/**
 * Looks for a request that works for an account and not without a login. First in `urls`, then in what the account's own app asks.
 * With `session` (an address) only that one counts. Returns who has no proof, and again() to repeat the check later.
 */
export async function checkLogins(accounts, { urls = [], watchers = {}, auth = false, session, send = realSend } = {}) {
  const proof = new Map(),
    visitors = new Map();
  const visitor = async (url) => {
    if (!visitors.has(url)) visitors.set(url, await send(accounts[0], url, { anon: true }).catch((e) => ({ error: e.message })));
    return visitors.get(url);
  };
  const as = (a, url) => send(a, url, { auth, watcher: watchers[a.ref] }).catch((e) => ({ error: e.message }));
  const left = () => accounts.filter((a) => !proof.has(a.ref));
  async function look(list, who) {
    const some = session ? list : [...new Set(list)].sort((x, y) => isMe(y) - isMe(x)).slice(0, TRIES);
    for (const url of some) {
      const todo = who.filter((a) => !proof.has(a.ref));
      if (!todo.length) return;
      const anon = await visitor(url);
      if (session && anon.error && !anon.blocked) fail(`The session check got no answer without a login (${anon.error})`);
      // Two answers with status 200 can differ for any reason. That only counts for an address that is about the login.
      if (ok(anon) && !anon.redirected && !session && !isMe(url)) continue;
      for (const a of todo) if (loggedIn(await as(a, url), anon)) proof.set(a.ref, url);
    }
  }
  await look(session ? [session] : urls, accounts);
  if (!session)
    for (const a of left()) {
      const w = watchers[a.ref];
      if (!w) continue;
      if (!w.requests.length) await w.reload();
      await look(
        w.requests.filter((r) => r.method === "GET").map((r) => r.url),
        [a],
      );
    }
  return {
    missing: left(),
    /** Who has lost the login since then? */
    async again() {
      const lost = [];
      for (const a of accounts) {
        const url = proof.get(a.ref);
        if (url && !loggedIn(await as(a, url), await visitor(url))) lost.push(a);
      }
      return lost;
    },
  };
}
