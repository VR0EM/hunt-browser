// Is it normal that someone gets this? Two colleagues share the settings of their team, and a list where all of that says "leak" hides the
// real one. We only say so when the server itself told that account about everything the request names, and in doubt we do not.
import { createHash } from "node:crypto";
import { graphql } from "./graphql.mjs";
import { COMMON, content, leaves, noise, refusal, telling } from "./verdict.mjs";

const PAGING = /^(first|last|limit|offset|skip|take|page|per_?page|page_?(size|number)|size|count)$/i;
/** Fields that say how to answer, not about whom. */
const HOW = /^(attribute|field|sort(_?by)?|order(_?by)?|direction|kind|type|\w+Type)$/i;
const ENUM = /^[A-Z]+(_[A-Z0-9]+)*$/;
const SECRET = /secret|token|passw|credential|private_?key|api_?key|access_?key|ssh/i;
/** An id that nobody has by chance, or by counting. */
const isId = (v) =>
  typeof v === "number"
    ? Number.isInteger(v) && v >= 1e6
    : /^\d{7,}$/.test(v) ||
      /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(v) ||
      (/^[\w-]{16,}$/.test(v) && /\d/.test(v) && /[a-z]/i.test(v));

/** What a request is about: the `ids` in it, and whether it names something `else` that we cannot follow, such as a low number. */
export function names({ url, body }) {
  const ids = new Set();
  let other = false;
  const add = (key, v) => {
    if (v === null || v === "" || typeof v === "boolean") return;
    if (PAGING.test(key) && /^\d+$/.test(v)) return;
    if (isId(v)) return void ids.add(String(v));
    if (typeof v === "string" && (ENUM.test(v) || (HOW.test(key) && /^\w+$/.test(v)))) return;
    other = true;
  };
  const u = new URL(url),
    q = graphql(body);
  for (const part of u.pathname.split("/").filter(Boolean))
    if (isId(part)) ids.add(part);
    else if (!/^v\d+$/.test(part) && !/^[a-z_.-]+$/i.test(part)) other = true;
  for (const [k, v] of u.searchParams) if (!(q && v === q.name)) add(k, v);
  if (body != null) {
    if (!q) other = true;
    for (const [k, v] of leaves(q?.variables ?? {})) add(k, v);
    if (q && !plainQuestion(body)) other = true;
  }
  return { ids, other };
}
/** Nothing is named in the question itself, as in user(id: "7"). */
const plainQuestion = (body) =>
  [JSON.parse(body)].flat().every(({ query }) => {
    const text = String(query ?? "");
    if (/"[^"]/.test(text) || /=\s*\d/.test(text)) return false;
    return [...text.matchAll(/(\w+)\s*:\s*\[?\s*-?\d/g)].every(([, k]) => PAGING.test(k));
  });

/** The same question, whoever asks it: the order of the fields does not matter. */
const sorted = (x) =>
  Array.isArray(x)
    ? x.map(sorted)
    : x && typeof x === "object"
      ? Object.fromEntries(
          Object.keys(x)
            .sort()
            .map((k) => [k, sorted(x[k])]),
        )
      : x;
const question = ({ method, url, body }) => {
  const q = graphql(body);
  return JSON.stringify([method, url, q ? [q.name, sorted(q.variables ?? {})] : (body ?? "")]);
};

const hash = (s) => createHash("sha256").update(s).digest("hex").slice(0, 12);
/** Without the ids and choices: many of the same kind should not push out the rest. */
export function kindOf({ method, url, body }) {
  const u = new URL(url),
    path = u.pathname
      .split("/")
      .map((p) => (isId(p) || /^\d+$/.test(p) ? "*" : p))
      .join("/");
  return `${method} ${u.origin}${path} ${body == null ? [...u.searchParams.keys()].sort() : graphql(body)?.name || hash(body)}`;
}
/**
 * Which `max` requests to repeat: first one of every kind, then the rest. The ones that name nobody go first, because their answers tell
 * what an account has itself.
 */
export function choose(list, max) {
  const seen = new Set(),
    first = [],
    rest = [];
  for (const r of list) {
    const k = kindOf(r);
    (seen.has(k) ? rest : first).push(r);
    seen.add(k);
  }
  const all = [...first, ...rest],
    about = ({ ids, other }) => ids.size > 0 || other;
  return { now: all.slice(0, max).sort((x, y) => about(names(x)) - about(names(y))), later: all.slice(max) };
}

/** What the server told every account about itself, in answers to questions that name nobody ("which teams am I in?"). */
export class Known {
  #by = new Map(); // account -> its values

  /** Looks at one compared request, and explains the verdicts for which there is a good reason. `watchers` = what everyone's own app asks. */
  explain(request, [owner, ...others], watchers = {}) {
    const { ids, other } = names(request);
    for (const r of others) {
      const got = r.anon || r.error || !(r.status >= 200 && r.status < 300) ? undefined : content(r);
      if (got === undefined || refusal(got)) continue;
      if (!ids.size && !other) this.#learn(r.ref, got);
      else if ((r.verdict.leak || r.verdict.look) && !r.verdict.open && ids.size && !other) {
        const why = this.#why(request, ids, r, got, watchers[r.ref]);
        if (why) r.verdict = { ...r.verdict, normal: true, text: `${r.verdict.text}, but ${why}` };
      }
    }
    return [owner, ...others];
  }
  #learn(ref, got) {
    if (!this.#by.has(ref)) this.#by.set(ref, new Set());
    const mine = this.#by.get(ref);
    for (const [k, v] of leaves(got)) {
      mine.add(JSON.stringify([k, v]));
      if (isId(v ?? "") || (v !== null && typeof v !== "boolean" && telling(v))) mine.add(String(v));
    }
  }
  #why(request, ids, r, got, watcher) {
    const mine = this.#by.get(r.ref);
    if (!mine || ![...ids].every((id) => mine.has(id))) return null;
    const said = leaves(got).filter((l) => !noise(l) && typeof l[1] !== "boolean");
    if (said.some(([k, v]) => SECRET.test(k) && String(v).length >= 8 && !ENUM.test(v))) return null;
    const isNew = ([k, v]) => !COMMON.test(k) && !ENUM.test(v) && !mine.has(String(v)) && !mine.has(JSON.stringify([k, v]));
    if (!said.some(isNew)) return `it only holds settings and what ${r.who} knows already. Try again when there is data in it`;
    const asked = question(request);
    if (watcher?.requests.some((q) => question(q) === asked)) return `${r.who}'s own app asks this too`;
    return null;
  }
}
