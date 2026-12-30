// Many apps only send the name and the number of a stored GraphQL query. What it does is then still in the app's own scripts.
// This reads the scripts a tab has loaded already, so nothing extra is sent.
const LONGEST = 20_000_000; // characters; a longer script is skipped
const KIND = "(?<kind>query|mutation|subscription)",
  Q = "\\\\?[\"'`]"; // a quote, also inside a text
const FORMS = [
  // Apollo and others: the parsed document, { kind: "OperationDefinition", operation: "query", name: { kind: "Name", value: "GetMe" } }
  `kind(?:${Q})?:\\s*${Q}OperationDefinition${Q},\\s*(?:${Q})?operation(?:${Q})?:\\s*${Q}${KIND}${Q},\\s*(?:${Q})?name(?:${Q})?:\\s*\\{\\s*(?:${Q})?kind(?:${Q})?:\\s*${Q}Name${Q},\\s*(?:${Q})?value(?:${Q})?:\\s*${Q}(?<name>\\w+)${Q}`,
  // Relay: { name: "GetMe", operationKind: "query" }
  `name(?:${Q})?:\\s*${Q}(?<name>\\w+)${Q},\\s*(?:${Q})?operationKind(?:${Q})?:\\s*${Q}${KIND}${Q}`,
  // The text itself: query GetMe($id: ID!) {
  `(?:["'\`\\n]|\\\\n)\\s{0,80}${KIND}\\s+(?<name>[_A-Za-z]\\w*)\\s*(?:\\(\\s*(?:\\\\n\\s*)*\\$|@\\w|\\{)`,
].map((f) => new RegExp(f, "g"));

/** Adds the operations in this script to `kinds`: name -> "query", "mutation" or "subscription", or "unclear" if the code says both. */
export function learnFrom(source, kinds = new Map()) {
  for (const form of FORMS)
    for (const m of source.matchAll(form)) {
      const { name, kind } = m.groups,
        have = kinds.get(name);
      kinds.set(name, have && have !== kind ? "unclear" : kind);
    }
  return kinds;
}

/** What we know of the app's code. All accounts of a command share one, because they load the same scripts. */
export class AppCode {
  kinds = new Map();
  #done = new Set(); // by the hash of the script
  #todo = new Map();
  /** Follows the scripts of one tab. */
  async follow(cdp, sessionId) {
    cdp.on((e) => {
      const p = e.params;
      if (e.method !== "Debugger.scriptParsed" || e.sessionId !== sessionId) return;
      if (/^https?:/.test(p.url) && !(p.length > LONGEST) && !this.#done.has(p.hash))
        this.#todo.set(`${sessionId} ${p.scriptId}`, { cdp, sessionId, scriptId: p.scriptId, hash: p.hash });
    });
    await cdp.send("Debugger.setSkipAllPauses", { skip: true }, sessionId).catch(() => {});
    await cdp.send("Debugger.enable", {}, sessionId, 30000);
    await cdp.send("Debugger.setSkipAllPauses", { skip: true }, sessionId); // a "debugger" line in the app must not stop the page
  }
  /** Reads the scripts that are new. */
  async learn() {
    const work = [...this.#todo.values()];
    this.#todo.clear();
    const next = async () => {
      for (let x; (x = work.pop());) {
        if (this.#done.has(x.hash)) continue;
        const r = await x.cdp.send("Debugger.getScriptSource", { scriptId: x.scriptId }, x.sessionId, 30000).catch(() => null);
        if (!r) continue; // the page is gone; the next one loads it again
        this.#done.add(x.hash);
        learnFrom(r.scriptSource, this.kinds);
      }
    };
    await Promise.all(Array.from({ length: 6 }, next));
    return this.kinds;
  }
}
