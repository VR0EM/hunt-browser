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
  if (a !== undefined && b !== undefined && JSON.stringify(shape(a)) === JSON.stringify(shape(b)))
    return { code: "same-shape", leak: false, text: "same kind of response with other content; often their own data" };
  return { code: "different", leak: false, text: `different response (${r.status})` };
}
