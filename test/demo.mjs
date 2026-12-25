// npm run demo: a fake app with a real bug, to try hunt-browser without touching anyone's server.
import { ask } from "../lib/client.mjs";
import * as S from "../lib/store.mjs";
import { start } from "./fixture.mjs";

const app = await start({ port: 4180, leaky: !process.argv.includes("--fixed") });
S.create("demo", ["a", "c"], { url: app.url, domains: ["127.0.0.1"] });
S.update("demo/a", { role: "owner" });
S.update("demo/c", { role: "member" });
for (const l of ["a", "c"]) {
  await ask("open", { ref: `demo/${l}`, url: `${app.url}/login?user=${l}` });
  S.update(`demo/${l}`, { ready: true });
}
console.log(`The demo app runs on ${app.url} (${app.leaky ? "with the bug" : "fixed"}). A and C are logged in.
In another terminal:

  hb experiment examples/access-removed.mjs         shows the plan
  hb experiment examples/access-removed.mjs --go    runs it

Ctrl-C stops the app. Remove the accounts with: hb rm demo/a --yes && hb rm demo/c --yes`);
