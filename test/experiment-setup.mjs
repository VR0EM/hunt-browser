// What both experiment suites need: a real Brave, the fake app and the example plan.
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CI_ARGS, start } from "./fixture.mjs";
export const HOME = (process.env.HUNT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "hb-exp-")));
process.env.HUNT_BRAVE_ARGS = JSON.stringify(CI_ARGS);
export const S = await import("../lib/store.mjs"),
  B = await import("../lib/brave.mjs"),
  R = await import("../lib/index.mjs"),
  { sleep } = await import("../lib/cdp.mjs"),
  X = await import("../lib/experiment.mjs"),
  { report } = await import("../lib/report.mjs"),
  { ask } = await import("../lib/client.mjs");
export const example = (await import("../examples/access-removed.mjs")).default,
  app = await start();
export const login = async (l) => {
  await ask("open", { ref: `demo/${l}`, url: `${app.url}/login?user=${l}` });
  await sleep(300);
};
/** The example with other streams and a shorter wait. */
export const plan = (stream, within = 3) => ({
  ...example,
  steps: example.steps.map((s) => (s.stream && s.as === "c" ? { as: "c", ...stream } : s.mustNotReceive ? { ...s, within } : s)),
});
export const go = async (x, opt) => {
  app.project.members = new Set(["alice", "bob", "carol"]);
  app.dropOnWrite = false;
  return X.run(X.check(x), opt);
};
export const streams = {
  fetch: { stream: "/api/projects/1/events" },
  socket: { socket: "/socket" },
  "page with fetch": { visit: "/p?via=fetch", watch: "/events" },
  "page with EventSource": { visit: "/p?via=es", watch: "/events" },
  "page with WebSocket": { visit: "/p?via=ws", watch: "/socket" },
};

test.before(async () => {
  S.create("demo", ["a", "c"], { url: app.url, domains: ["127.0.0.1"] });
  await login("a");
  await login("c");
});
test.after(async () => {
  await R.done();
  await ask("quit");
  app.stop();
  for (let i = 0; i < 50 && B.pid(); i++) await sleep(100);
  fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 5 });
  setTimeout(() => process.exit(), 500).unref();
});
