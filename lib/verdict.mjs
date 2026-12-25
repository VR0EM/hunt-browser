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

/** Every single value in a JSON response, with its place. */
const leaves = (x, at = "", d = 0) =>
  x && typeof x === "object" ? (d > 20 ? [] : Object.entries(x).flatMap(([k, v]) => leaves(v, `${at}/${k}`, d + 1))) : [[at, x]];
/** Which part of the owner's values does this response repeat? A time or request number may differ, the data does not. */
function overlap(a, b) {
  const own = leaves(a).filter(([, v]) => v !== null && v !== "" && typeof v !== "boolean"),
    other = new Map(leaves(b));
  return { same: own.filter(([k, v]) => other.get(k) === v).length, of: own.length };
}

/** Verdict on someone else's response, compared with the owner's. `leak` = worth a look. */
export function judge(owner, r) {
  if (r.error) return { code: "error", leak: false, text: r.error };
  if (!ok(owner))
    return {
      code: "no-baseline",
      leak: false,
      text: `${owner.who} gets no answer either (${owner.error || owner.status}), so this proves nothing`,
    };
  if (!ok(r)) return { code: "refused", leak: false, text: `refused (${r.status})` };
  if (r.redirected && !owner.redirected)
    return { code: "redirected", leak: false, text: `redirected to ${new URL(r.url).pathname}` };
  const same = r.hash === owner.hash && r.length === owner.length;
  const html = /html/.test(owner.type);
  if (same && html) return { code: "same-page", leak: false, text: "same HTML; often just the empty app" };
  if (same && !owner.length) return { code: "empty", leak: false, text: "both responses are empty" };
  if (same) return { code: "same", leak: true, text: `gets exactly the same as ${owner.who}` };
  const a = json(owner.body),
    b = json(r.body);
  if (a !== undefined && b !== undefined && JSON.stringify(shape(a)) === JSON.stringify(shape(b))) {
    const { same: n, of } = overlap(a, b);
    if (n >= 2 && n / of >= 0.6)
      return { code: "nearly-same", leak: true, text: `gets ${n} of the ${of} values that ${owner.who} gets` };
    return { code: "same-shape", leak: false, text: "same kind of response with other content; often their own data" };
  }
  return { code: "different", leak: false, text: `different response (${r.status})` };
}
