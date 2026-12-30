// Follows what the app asks while someone (you, or an agent) uses it.
import { sleep } from "./cdp.mjs";
import { fail } from "./store.mjs";

/** Everything the app asks from now on, until `stopped()` says so. `onSeen` gets the list so far, a few times per second. */
export async function record(watcher, code, stopped, onSeen = () => {}) {
  const from = Date.now();
  for (;;) {
    const last = stopped();
    if (last) await sleep(500); // what the last click asked for
    if (watcher.cdp.closed) fail("The recording stopped: the agent was paused or Brave was closed. Nothing was compared.");
    await code.learn(); // while the page is there: another page has other scripts
    const seen = watcher.requests.filter((r) => r.t >= from);
    onSeen(seen);
    if (last) return seen;
    await sleep(300);
  }
}
