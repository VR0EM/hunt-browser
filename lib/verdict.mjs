// Compares two responses: does someone get what only the owner should get?
export const shape = (x, d = 0) =>
  d > 8
    ? "…"
    : Array.isArray(x)
      ? x.length
        ? [shape(x[0], d + 1)]
        : []
      : x && typeof x === "object"
        ? Object.fromEntries(
            Object.keys(x)
              .sort()
              .map((k) => [k, shape(x[k], d + 1)]),
          )
        : x === null
          ? "null"
          : typeof x;
export const json = (b) => {
  try {
    return JSON.parse(b);
  } catch {
    return undefined;
  }
};
export const ok = (r) => !r.error && r.status >= 200 && r.status < 300;

/** Every single value in a JSON response, with the name of its field. The place in a list does not count: B may get another order. */
export const leaves = (x, key = "", d = 0) =>
  x && typeof x === "object"
    ? d > 20
      ? []
      : Object.entries(x).flatMap(([k, v]) => leaves(v, Array.isArray(x) ? key : k, d + 1))
    : [[key, x]];
/** Says nothing about whose data it is: empty values, page numbers and "it worked". */
export const noise = ([k, v]) =>
  v === null ||
  v === "" ||
  v === 0 ||
  /^(__typename|(start|end|next|prev|previous)?_?cursor)$/i.test(k) || // GraphQL: the kind of object, and the place in a list
  /^has_?(next|prev|previous|more)(_?page)?$/i.test(k) ||
  /^(page|per_?page|page_?size|limit|offset)$/i.test(k) ||
  (/^(status|code|status_?code|message|result)$/i.test(k) && /^(200|ok|success)$/i.test(v));
/** Settings that most accounts have in common, so the same value says nothing either. */
export const COMMON = /^(lang|language|locale|tz|time_?zone|currency|theme|plan|tier)$/i;
const values = (x) => leaves(x).filter((l) => !noise(l) && typeof l[1] !== "boolean" && !COMMON.test(l[0]));
/** A value that two accounts do not share by chance, such as an address, a long number or a name with a space. */
export const telling = (v) => (typeof v === "number" ? Math.abs(v) >= 1000 : v.length >= 6 && !/^[a-z_]+$/i.test(v));

/** Which of the owner's values does the other response repeat? */
function overlap(own, other) {
  const left = new Map();
  for (const l of other) left.set(JSON.stringify(l), (left.get(JSON.stringify(l)) || 0) + 1);
  const same = own.filter((l) => {
    const k = JSON.stringify(l),
      n = left.get(k) || 0;
    if (n) left.set(k, n - 1);
    return n > 0;
  });
  return {
    same,
    n: same.length,
    of: own.length,
    share: own.length ? same.length / own.length : 0,
    telling: same.some((l) => telling(l[1])),
  };
}

/** Every object with an id, by its place (without list positions) and id. `top` = not inside another object with an id. */
function records(x, at = "", top = true, out = new Map(), d = 0) {
  if (!x || typeof x !== "object" || d > 20) return out;
  if (Array.isArray(x)) {
    for (const v of x) records(v, `${at}/*`, top, out, d + 1);
    return out;
  }
  const idKey = Object.keys(x).find(
    (k) => /^(_?id|uuid|guid)$/i.test(k) && ["string", "number"].includes(typeof x[k]) && x[k] !== "",
  );
  if (idKey) {
    const { [idKey]: id, ...rest } = x;
    out.set(`${at} ${JSON.stringify(id)}`, { at, top, rest });
  }
  for (const [k, v] of Object.entries(x)) records(v, `${at}/${k}`, top && !idKey, out, d + 1);
  return out;
}

const onlyGraphql = (x) => Object.keys(x).every((k) => ["data", "errors", "extensions"].includes(k));
/** GraphQL says no with status 200: errors, and no data. */
export const refusal = (x) =>
  Array.isArray(x)
    ? x.length > 0 && x.every(refusal)
    : !!x &&
      typeof x === "object" &&
      Array.isArray(x.errors) &&
      x.errors.length > 0 &&
      onlyGraphql(x) &&
      leaves(x.data ?? null).every(([, v]) => v === null);
/** An answer with `data`, as GraphQL gives it, but with nothing in there. */
export const nothing = (x) =>
  Array.isArray(x)
    ? x.length > 0 && x.every(nothing)
    : !!x && typeof x === "object" && "data" in x && onlyGraphql(x) && leaves(x.data).every(([, v]) => v === null);
/** The answer itself. GraphQL adds `extensions` about the request, such as its cost, and that says nothing about whose data it is. */
export const content = (r) => {
  const x = json(r.body),
    strip = (y) => {
      if (!y || typeof y !== "object" || !("extensions" in y) || !("data" in y || "errors" in y)) return y;
      return Object.fromEntries(Object.entries(y).filter(([k]) => k !== "extensions"));
    };
  return Array.isArray(x) ? x.map(strip) : strip(x);
};

/** The owner's values that the other one gets too, the most telling ones first. */
export function sameValues(owner, r, most = 25) {
  const [a, b] = [owner, r].map(content);
  if (a === undefined || b === undefined) return [];
  const seen = new Set();
  return overlap(values(a), values(b))
    .same.filter((l) => !seen.has(JSON.stringify(l)) && seen.add(JSON.stringify(l)))
    .sort((x, y) => telling(y[1]) - telling(x[1]))
    .slice(0, most);
}

const no = (code, text) => ({ code, leak: false, look: false, text });
const maybe = (code, text) => ({ code, leak: false, look: true, text });
const leak = (code, text) => ({ code, leak: true, look: false, text });

/** Two different JSON responses: does the other one hold the owner's data? Null = no sign of that. */
function repeats(a, b, who) {
  const all = overlap(values(a), values(b)),
    own = records(a),
    other = records(b),
    tops = [...own].filter(([, r]) => r.top),
    places = new Set(tops.map(([, r]) => r.at));
  const some = (n, of) => `gets ${n} of the ${of} values that ${who} gets`;
  if (![...other.values()].some((r) => places.has(r.at))) {
    // Nothing to recognize an object by, so only the values count.
    if (all.n >= 2 && all.share >= 0.6) return leak("nearly-same", some(all.n, all.of));
    return all.n && (all.share >= 0.5 || all.telling) ? maybe("partly-same", some(all.n, all.of)) : null;
  }
  const shared = tops.filter(([k]) => other.has(k));
  if (shared.length) {
    const parts = shared.map(([k, r]) => overlap(values(r.rest), values(other.get(k).rest))),
      n = parts.reduce((t, p) => t + p.n, 0),
      of = parts.reduce((t, p) => t + p.of, 0);
    const text = tops.length > 1 ? `gets ${shared.length} of the ${tops.length} items that ${who} gets` : some(n + 1, of + 1); // + the id
    if (n && (n / of >= 0.5 || n >= 4)) return leak("nearly-same", text);
    return maybe("partly-same", n ? text : `gets the same id as ${who}, with other content`);
  }
  // Another object. Something inside it can still be the owner's, and two new accounts can look alike.
  if ([...own].some(([k, r]) => !r.top && other.has(k) && overlap(values(r.rest), values(other.get(k).rest)).telling))
    return maybe("partly-same", `gets something else, but a part of it is the same as ${who} gets`);
  return all.n >= 4 && all.share >= 0.8 ? maybe("partly-same", `${some(all.n, all.of)}, under another id`) : null;
}

/** Verdict on someone else's response, compared with the owner's. `leak` = the owner's data, `look` = perhaps, check it. */
export function judge(owner, r) {
  if (r.error) return no("error", r.error);
  const a = content(owner),
    b = content(r);
  if (!ok(owner) || refusal(a))
    return no(
      "no-baseline",
      `${owner.who} gets no answer either (${owner.error || (ok(owner) ? "GraphQL error" : owner.status)}), so this proves nothing`,
    );
  if (!ok(r)) return no("refused", `refused (${r.status})`);
  if (r.redirected && !owner.redirected) return no("redirected", `redirected to ${new URL(r.url).pathname}`);
  if (refusal(b)) return no("refused", "refused (GraphQL error)");
  if (nothing(b) && !nothing(a)) return no("empty", "gets no data");
  const same =
    (r.hash === owner.hash && r.length === owner.length) ||
    (a !== undefined && b !== undefined && JSON.stringify(a) === JSON.stringify(b));
  if (same && /html/.test(owner.type)) return no("same-page", "same HTML; often just the empty app");
  if (same && (!owner.length || (a !== undefined && leaves(a).every(noise)))) return no("empty", "both responses are empty");
  if (same) return leak("same", `gets exactly the same as ${owner.who}`);
  if (a !== undefined && b !== undefined) {
    const found = repeats(a, b, owner.who);
    if (found) return found;
    if (JSON.stringify(shape(a)) === JSON.stringify(shape(b)))
      return no("same-shape", "same kind of response with other content; often their own data");
  }
  return no("different", `different response (${r.status})`);
}

/**
 * Does a visitor get everything of the owner that this account gets? Values that change with every answer, such as a time, may
 * differ, but then the visitor must have that field too: a new secret for every request is not public.
 */
function coveredBy(visitor, r, owner) {
  const [v, b, a] = [visitor, r, owner].map(content);
  if ([v, b, a].includes(undefined)) return false;
  const fields = (x) => new Set(leaves(x).flatMap(([k, y]) => (y === null || y === "" ? [] : [k]))),
    has = fields(v),
    got = overlap(leaves(b), leaves(a)).same;
  return [...fields(b)].every((k) => has.has(k)) && overlap(got, leaves(v)).n === got.length;
}

/**
 * The verdict on everyone after the owner. `open` = someone without a login gets it too. A visitor who gets only a part does not
 * explain why another account gets more.
 */
export function judgeAll([owner, ...others]) {
  const verdicts = others.map((r) => judge(owner, r)),
    at = others.findIndex((r) => r.anon),
    anon = verdicts[at]?.leak ? others[at] : null;
  return verdicts.map((v, i) => ({
    ...v,
    open:
      !!anon &&
      v.leak &&
      (i === at || verdicts[at].code === "same" || others[i].hash === anon.hash || coveredBy(anon, others[i], owner)),
  }));
}
/** In front of a verdict: ! the owner's data, ? check it, = also without a login, ~ probably meant for them (see normal.mjs). */
export const sign = (v) => (v.open ? "=" : v.normal ? "~" : v.leak ? "!" : v.look ? "?" : " ");
