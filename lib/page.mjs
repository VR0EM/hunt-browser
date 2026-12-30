// Makes the page short enough for an AI program to read often: a snapshot of Playwright, without everything that says nothing, or only
// what changed in it. The words and the refs of everything you can use stay; `full` in browse gives the original.

/** What you can use on a page. Only these keep their ref, and so does anything else that shows a hand under the mouse. */
const USE =
  /^(button|link|textbox|searchbox|combobox|listbox|checkbox|radio|switch|slider|spinbutton|tab|menuitem|menuitemcheckbox|menuitemradio|option|treeitem|iframe)$/;
/** Boxes that only matter for how the page looks. */
const PLAIN =
  /^(generic|none|presentation|paragraph|text|strong|emphasis|code|time|separator|rowgroup|list|listitem|figure|document)$/;
const LONG_ID = /[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/gi;
const squash = (s) => s.replace(/\s+/g, " ").trim();

const unquote = (s) => {
  if (!/^".*"$/.test(s)) return s;
  try {
    return JSON.parse(s);
  } catch {
    return s.slice(1, -1);
  }
};
/** One line of a snapshot: what it is, its name, ref, marks such as [disabled], and the text behind it. */
function parseLine(line) {
  let s = line;
  // YAML puts quotes around a whole line when there is something special in it.
  const q = /^'((?:[^']|'')*)'(:?)(.*)$/.exec(s);
  if (q) s = q[1].replaceAll("''", "'") + q[2] + q[3];
  const [, role, name, marks, text] =
    /^(\/?[\w-]+)(?: ("(?:[^"\\]|\\.)*"|\/.*?\/(?= \[|:|$)))?((?: \[[^\]]*\])*)(?::(?: (.*))?)?$/.exec(s) || [];
  if (!role) return { role: "text", name: "", text: unquote(s), marks: [], kids: [] };
  const list = [...(marks || "").matchAll(/\[([^\]]*)\]/g)].map((m) => m[1]);
  return {
    role,
    name: squash(name ? unquote(name) : ""),
    text: squash(text ? unquote(text) : ""),
    ref: list.find((m) => m.startsWith("ref="))?.slice(4),
    hand: list.includes("cursor=pointer"),
    marks: list.filter((m) => !/^(ref=|cursor=|level=|aria-hidden)/.test(m)),
    kids: [],
  };
}
function parse(snapshot) {
  const top = { kids: [] },
    open = [[-1, top]];
  for (const line of snapshot.split("\n")) {
    const [, space, rest] = /^(\s*)- (.*)$/.exec(line) || [];
    if (rest === undefined) continue;
    while (open.at(-1)[0] >= space.length) open.pop();
    const node = parseLine(rest),
      parent = open.at(-1)[1];
    if (node.role === "/url") parent.url = node.text;
    else if (node.role.startsWith("/")) parent.marks?.push(`${node.role.slice(1)}: ${node.text}`);
    else parent.kids.push(node);
    open.push([space.length, node]);
  }
  return top.kids;
}

/** All words in a node, for something without a name of its own. */
const words = (n) => {
  let all = squash([n.name, n.text].filter(Boolean).join(" "));
  for (const w of n.kids.map(words)) if (w && !all.includes(w)) all = squash(`${all} ${w}`);
  return all;
};
/** `said` = the names of what this is in: words that are in there already are not repeated. */
function shorten(node, said) {
  const n = { ...node },
    usable = n.ref && (USE.test(n.role) || n.hand);
  if (usable && !n.name) {
    // The name of a row you can click is what is in it, as long as that is not half a page.
    const w = words({ ...n, name: "" });
    if (w && w.length <= 160 && !n.text) n.name = w;
  }
  const inside = n.name ? `${said}\n${n.name}` : said;
  n.kids = joined(n.kids.flatMap((k) => shorten(k, inside)));
  if (n.role === "text" || (PLAIN.test(n.role) && !usable)) {
    const own = squash([n.name, n.text].filter(Boolean).join(" ")),
      marks = n.marks.filter((m) => m !== "active");
    return [...(own && !said.includes(own) ? [{ role: "text", name: "", text: own, marks, kids: [] }] : []), ...n.kids];
  }
  if (n.text && inside.includes(n.text)) n.text = "";
  if (usable) {
    const [only] = n.kids;
    if (n.kids.length === 1 && only.role === "text" && !n.text) Object.assign(n, { text: only.text, kids: [] }); // what is filled in
    return [n];
  }
  // A picture without a name, a box with nothing in it, or a hidden button that says what is there already.
  if (!n.name && !n.text && !n.kids.length) return [];
  if (n.name && said.includes(n.name)) return n.kids;
  if (!n.name && !n.text && n.kids.length === 1) return n.kids;
  return [n];
}
/** Texts next to each other on one line. */
function joined(list) {
  const out = [];
  for (const n of list) {
    const before = out.at(-1),
      loose = (x) => x?.role === "text" && !x.marks.length;
    if (loose(before) && loose(n) && before.text.length + n.text.length < 200) before.text += ` · ${n.text}`;
    else out.push(n.role === "text" ? { ...n } : n);
  }
  return out;
}

function write(nodes, origin, depth = 0, out = []) {
  for (const n of nodes) {
    const parts = [
      n.role === "text" ? "" : n.role === "generic" ? "clickable" : n.role,
      n.name && JSON.stringify(n.name),
      n.ref && (USE.test(n.role) || n.hand) && `[${n.ref}]`,
    ];
    if (n.marks.length) parts.push(`(${n.marks.join(", ")})`);
    if (n.url && n.url !== "#") parts.push(`-> ${origin && n.url.startsWith(`${origin}/`) ? n.url.slice(origin.length) : n.url}`);
    if (n.text) parts.push(n.role === "text" ? n.text : `= ${n.text}`);
    out.push(" ".repeat(depth) + parts.filter(Boolean).join(" "));
    write(n.kids, origin, depth + 1, out);
  }
  return out;
}
/** A snapshot as short lines. `url` is the address of the page. */
export const compact = (snapshot, url) =>
  write(joined(parse(snapshot).flatMap((n) => shorten(n, ""))), url && URL.parse(url)?.origin);

const depth = (line) => line.length - line.trimStart().length;
/** The lines for which `pick` says yes, each with the lines it is in. */
function withPlace(lines, pick) {
  const out = [],
    above = [];
  let last = -1;
  for (const [i, line] of lines.entries()) {
    while (above.length && depth(lines[above.at(-1)]) >= depth(line)) above.pop();
    if (pick(line, i)) {
      for (const a of above) if (a > last) out.push(lines[a]);
      out.push(line);
      last = i;
    }
    above.push(i);
  }
  return out;
}
/** What is different from `before`, or null when that is no shorter than the page itself. */
export function changes(before, now) {
  const count = (list) => {
    const m = new Map();
    for (const l of list) m.set(l.trim(), (m.get(l.trim()) || 0) + 1);
    return m;
  };
  const take = (left) => (l) => {
    const n = left.get(l.trim()) || 0;
    if (n) left.set(l.trim(), n - 1);
    return !n;
  };
  const fresh = withPlace(now, take(count(before))),
    gone = before.filter(take(count(now))).map((l) => l.trim());
  const size = (l) => l.join("\n").length;
  return size(fresh) > size(now) * 0.85 ? null : { fresh, gone };
}
/** Everything on the page with this text in it, with its place. */
export const search = (lines, text) => {
  const t = squash(text).toLowerCase();
  let inside = -1; // what is in something that was found belongs to it
  return withPlace(lines, (l) => {
    if (inside >= 0 && depth(l) > inside) return true;
    inside = l.toLowerCase().includes(t) ? depth(l) : -1;
    return inside >= 0;
  });
};
/** Long ids that keep coming back, once in full and then short. Nothing gets lost. */
export function withIds(text) {
  const count = new Map();
  for (const [id] of text.matchAll(LONG_ID)) count.set(id, (count.get(id) || 0) + 1);
  const often = [...count].filter(([, n]) => n >= 3).map(([id]) => id);
  if (!often.length) return text;
  const names = new Map(often.map((id, i) => [id, `{id${i + 1}}`]));
  return `${[...names].map(([id, n]) => `${n} = ${id}`).join(", ")}\n${text.replace(LONG_ID, (id) => names.get(id) || id)}`;
}
/** The first part, up to the end of a line. */
export function firstPart(text, most) {
  if (text.length <= most) return [text, false];
  const end = text.lastIndexOf("\n", most);
  return [text.slice(0, end > most / 2 ? end : most), true];
}
