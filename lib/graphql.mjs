// GraphQL sends everything as POST, also what only reads. This tells the two apart. In doubt it says "may change something".
import { json } from "./verdict.mjs";

/** The only fields of a request that we understand. With another one (documentId, for example) the server may run something else. */
const FIELDS = new Set(["query", "operationName", "variables", "extensions"]);
/** With a stored query these say which one. That is fine when the app's own code tells what it does. */
const STORED = new Set([...FIELDS, "id", "documentId", "queryId", "doc_id"]);
const TOKEN = /"""(?:\\"""|[\s\S])*?"""|"(?:\\.|[^"\\\n\r])*"|#[^\n\r]*|[@$]?[_A-Za-z]\w*|[{}()[\]]|"/g;

/** The operations in a GraphQL document, as { kind, name }. Null if we cannot follow it. */
export function operations(text) {
  if (typeof text !== "string") return null;
  const out = [],
    open = [];
  let now = null; // the definition we are in
  for (const [t] of text.matchAll(TOKEN)) {
    if (t === '"') return null; // a text that never ends
    if (t[0] === '"' || t[0] === "#") continue;
    if (!now) {
      if (!["{", "query", "mutation", "subscription", "fragment"].includes(t)) return null;
      now = { kind: t === "{" ? "query" : t, name: "" };
      if (now.kind !== "fragment") out.push(now);
      if (t !== "{") {
        now.fresh = true;
        continue;
      }
    }
    if (now.fresh && /^\w/.test(t)) now.name = t;
    now.fresh = false;
    if ("{([".includes(t)) open.push(t);
    else if ("})]".includes(t)) {
      if (open.pop() !== { "}": "{", ")": "(", "]": "[" }[t]) return null;
      if (t === "}" && !open.length) now = null; // the selection is closed, so the next definition starts
    }
  }
  return now || !out.length ? null : out.map(({ kind, name }) => ({ kind, name }));
}

const one = (x, kinds) => {
  if (!x || typeof x !== "object" || Array.isArray(x)) return null;
  const ops = operations(x.query),
    name = typeof x.operationName === "string" ? x.operationName : "";
  if (!ops && !name && !x.extensions?.persistedQuery) return null;
  const known = !ops && !x.query ? kinds?.get(name) : undefined,
    only = (fields) => Object.keys(x).every((k) => fields.has(k));
  return {
    name: name || ops?.find((o) => o.name)?.name || "",
    // Every operation in the text has to be a query, whichever one is meant.
    reads: ops ? ops.every((o) => o.kind === "query") && only(FIELDS) : known === "query" && only(STORED),
    hidden: !ops && (!known || known === "unclear"),
    variables: x.variables,
  };
};

/**
 * What a GraphQL request does: { name, reads, hidden, variables }, or null if this is no GraphQL. `reads` = we saw the whole text and it
 * only asks. `hidden` = we cannot tell: the app only sends the number of a stored query, for example. `kinds` = what the app's own code says
 * about those: name -> "query" or something else (see appcode.mjs).
 */
export function graphql(body, kinds) {
  const x = typeof body === "string" ? json(body) : undefined;
  if (!Array.isArray(x)) return one(x, kinds);
  const all = x.map((y) => one(y, kinds));
  if (!all.length || all.includes(null)) return null;
  return {
    name: [...new Set(all.map((o) => o.name).filter(Boolean))].join("+"),
    reads: all.every((o) => o.reads),
    hidden: all.some((o) => o.hidden),
    variables: all.map((o) => o.variables),
  };
}

export const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);
/** Does this request only read? A GraphQL question in a POST does; anything we are not sure about does not. */
export function reads(method, url, body, kinds) {
  // Some servers also take GraphQL from the address. There it can be a mutation, even with GET.
  for (const q of new URL(url).searchParams.getAll("query")) if (operations(q)?.some((o) => o.kind !== "query")) return false;
  return SAFE.has(method) || (method === "POST" && !!graphql(body, kinds)?.reads);
}
