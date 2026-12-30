// Sidebar: pick an account, log in, pause the agent, and see what happened. Nothing else.
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
let state = null,
  chosen = localStorage.getItem("program"),
  current = null,
  busy = false,
  message = "",
  drawn = "",
  drawnLog = "";
const found = new Map(); // run -> what it found, for the runs that are folded open

// Our key never leaves this page. If hunt-browser was closed, another program could be listening on its port; so the service first
// proves that it knows the key, we only send signatures that are of no use to anyone else, and every answer is signed as well.
const service = `http://127.0.0.1:${HB.port}`;
let nonce = null;
async function sign(text) {
  const bytes = (x) => new TextEncoder().encode(x),
    key = await crypto.subtle.importKey("raw", bytes(HB.key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes(text)))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
/** Never waits forever: a program that listens but does not answer would block every button. */
const post = (at, seconds, more) => fetch(service + at, { method: "POST", signal: AbortSignal.timeout(seconds * 1000), ...more });
async function meet() {
  const c = crypto.randomUUID(),
    d = await (await post(`/hello?c=${c}`, 3)).json(); // POST: only then Brave says that we are the sidebar
  if (d.proof !== (await sign(`service ${c} ${d.nonce}`))) throw new Error("That is not hunt-browser");
  nonce = d.nonce;
}
async function call(name, body = {}, again = true) {
  try {
    if (!nonce || name !== "state") await meet(); // a button first checks who is there now
    const text = JSON.stringify(body),
      signed = await sign(`${nonce} ${name} ${text}`),
      r = await post(`/api/${name}`, name === "state" ? 3 : 30, {
        headers: { "x-hb-sign": signed, "content-type": "application/json" },
        body: text,
      });
    if (r.status === 403 && again) {
      nonce = null; // a new service took over
      return call(name, body, false);
    }
    const answer = await r.text();
    if (r.headers.get("x-hb-proof") !== (await sign(`answer ${signed} ${answer}`))) throw new Error("That is not hunt-browser");
    const d = JSON.parse(answer);
    if (!r.ok) throw Object.assign(new Error(d.error || "That did not work"), { answered: true });
    return d;
  } catch (e) {
    if (!e.answered) nonce = null;
    throw ["TypeError", "TimeoutError"].includes(e.name) ? new Error("hunt-browser does not answer. Try again in a moment") : e;
  }
}
async function act(name, body) {
  if (busy) return;
  busy = true;
  message = "";
  draw();
  try {
    return await call(name, body);
  } catch (e) {
    message = e.message;
  } finally {
    busy = false;
    await refresh();
  }
}
/** Which account does the front tab belong to? undefined = not a normal page, null = outside every account. */
async function look() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return { ref: undefined };
  const target = (await chrome.debugger.getTargets()).find((t) => t.tabId === tab.id);
  return { ref: target && state?.tabs[target.id], url: tab.url || "" };
}
/** The program that is shown. */
const program = () => state?.programs.find((x) => x.name === chosen) || state?.programs[0];
/** Is this run still going, or did it end since we asked what it found? */
const going = (run) => {
  const e = state?.activity?.find((x) => x.run === run);
  return e && `${e.state} ${e.done}` !== found.get(run)?.at;
};
async function lookUp(run) {
  const e = state?.activity?.find((x) => x.run === run),
    at = e && `${e.state} ${e.done}`;
  try {
    found.set(run, { at, ...(await call("found", { run })) });
  } catch (x) {
    found.set(run, { at, list: [], notes: [], error: x.message });
  }
}
async function refresh() {
  try {
    state = await call("state", { activity: program()?.name || true });
    await Promise.all([...found.keys()].filter(going).map(lookUp));
    const was = current?.ref;
    current = await look();
    if (current.ref && current.ref !== was) chosen = current.ref.split("/")[0]; // follow the tab the human is looking at
  } catch {
    state = null;
  }
  draw();
}
function outside() {
  // a page of a program, open outside every account: do not log in there
  if (!state || state.paused || current?.ref !== null || !/^https?:/.test(current.url)) return false;
  const h = new URL(current.url).hostname;
  return state.programs.some((p) => p.domains.some((d) => h === d || h.endsWith(`.${d}`)));
}
function row(a) {
  const li = el("li"),
    b = el("button", "row"),
    dot = el("span", "dot");
  dot.style.background = a.color;
  dot.setAttribute("aria-hidden", "true");
  if (current?.ref === a.ref) b.setAttribute("aria-current", "true");
  const status = a.busy ? "Agent" : state.login === a.ref ? "Logging in" : a.ready ? "" : "Log in";
  b.append(dot, el("span", "", a.label), el("span", "role", a.role || ""), el("span", "end", status));
  b.setAttribute("aria-label", [`Account ${a.label}`, a.role, status].filter(Boolean).join(", "));
  b.onclick = () => act(a.ready ? "show" : "login", { ref: a.ref });
  li.append(b);
  if (a.alias && (state.login === a.ref || (!a.ready && current?.ref === a.ref))) {
    // Click the address itself to copy it; it belongs to the account, so it sits in the same box.
    const copy = el("button", "alias", a.alias);
    copy.title = "Copy address";
    copy.setAttribute("aria-label", `Copy ${a.alias}`);
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(a.alias);
      } catch {
        message = `Could not copy. Select it here: ${a.alias}`;
        return draw();
      }
      copy.textContent = "Copied";
      copy.setAttribute("aria-label", "Copied");
      copy.classList.add("done");
      setTimeout(() => {
        copy.textContent = a.alias;
        copy.setAttribute("aria-label", `Copy ${a.alias}`);
        copy.classList.remove("done");
      }, 1400);
    };
    li.classList.add("group");
    if (current?.ref === a.ref) li.classList.add("on");
    li.append(copy);
  }
  return li;
}
const BY = { AI: "AI", hb: "hb", you: "You" };
/** One thing that happened. A run folds open to show what it found. */
function entry(e) {
  const li = el("li", e.state),
    color = program()?.accounts.find((a) => a.label === e.who)?.color,
    dot = el("span", "dot"),
    box = el(e.run ? "button" : "div", "entry"),
    words = el("span", "words"),
    time = new Date(e.t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
    count = e.state === "busy" && e.total ? `${e.done} of ${e.total}` : "",
    sub = [e.state === "failed" ? "Failed" : "", count, e.result].filter(Boolean).join(". ");
  if (color) dot.style.background = color;
  dot.setAttribute("aria-hidden", "true");
  words.append(
    el("span", "by", [BY[e.by], e.who].filter(Boolean).join(", ")),
    el("span", "", e.text + (e.times ? ` (${e.times}×)` : "")),
  );
  if (sub) words.append(el("span", "sub", sub));
  box.append(dot, words, el("time", "end", e.state === "busy" ? "Now" : time));
  li.append(box);
  if (!e.run) return li;
  const open = found.get(e.run);
  box.dataset.run = e.run;
  box.setAttribute("aria-expanded", !!open);
  box.onclick = async () => {
    if (!found.delete(e.run)) await lookUp(e.run);
    drawLog();
  };
  if (open) {
    const list = el("ul", "found");
    for (const r of open.list) {
      const item = el("li");
      item.append(el("b", "", r.sign), el("span", "", r.title), ...r.who.map((w) => el("span", "sub", w)));
      list.append(item);
    }
    for (const n of [open.error, ...open.notes, `More: hb results ${e.run}`].filter(Boolean)) list.append(el("li", "sub", n));
    li.append(list);
  }
  return li;
}
function drawLog() {
  const list = (state?.activity || []).filter((e) => e.program === program()?.name).reverse(),
    now = JSON.stringify([list, [...found]]);
  if (now === drawnLog) return;
  drawnLog = now;
  const at = document.activeElement?.dataset?.run;
  $("activity").hidden = !list.length;
  $("log").replaceChildren(...list.map(entry));
  if (at)
    $("log")
      .querySelector(`[data-run="${CSS.escape(at)}"]`)
      ?.focus();
}
function draw() {
  drawLog();
  // Only redraw when something changed, otherwise focus jumps and it flickers.
  const shown = state?.programs.map((p) => [p.name, p.accounts.map((a) => ({ ...a, url: 0, tabs: 0 }))]);
  const now = JSON.stringify([shown, state?.paused, state?.login, chosen, current?.ref, outside(), busy, message]);
  if (now === drawn) return;
  drawn = now;
  const focus = document.activeElement?.closest?.("#accounts li"),
    at = focus ? [...$("accounts").children].indexOf(focus) : -1,
    kind = document.activeElement?.className.split(" ")[0]; // the account itself, or its address
  const programs = state?.programs || [],
    p = program();
  $("program").hidden = !p;
  if (JSON.stringify([...$("program").options].map((o) => o.value)) !== JSON.stringify(programs.map((x) => x.name)))
    $("program").replaceChildren(...programs.map((x) => el("option", "", x.name)));
  if (p) $("program").value = p.name;
  $("accounts").replaceChildren(...(p?.accounts || []).map(row));
  if (at >= 0) {
    const li = $("accounts").children[at];
    (li?.querySelector(`.${kind}`) || li?.querySelector("button"))?.focus();
  }
  $("add").hidden = !p;
  $("add").disabled = !!state?.paused;
  document.body.setAttribute("aria-busy", busy);
  $("note").textContent = !state
    ? "No connection to hunt-browser. Start it with: hb ui"
    : message ||
      (!p
        ? "No programs yet. Run hb in a terminal to see how to add one."
        : outside()
          ? "This tab belongs to no account. Do not log in here; pick an account above."
          : state.paused && !state.login
            ? "The agent is paused."
            : "");
  $("note").classList.toggle("error", !state || !!message);
  const c = $("control");
  c.hidden = !state;
  if (!state) return;
  c.className = `row${state.login ? " main" : ""}`;
  c.textContent = state.login ? "Done logging in" : state.paused ? "Let the agent continue" : "Pause the agent";
}
$("program").onchange = (e) => {
  chosen = e.target.value;
  localStorage.setItem("program", chosen);
  draw();
};
$("add").onclick = async () => {
  const made = await act("create", { program: $("program").value });
  if (made) await act("login", { ref: made.ref });
};
$("control").onclick = () => act(state.paused ? "resume" : "pause");
chrome.tabs.onActivated.addListener(refresh);
chrome.tabs.onUpdated.addListener((_, i) => {
  if (i.url || i.status === "complete") refresh();
});
setInterval(() => {
  if (!busy && !document.hidden) refresh();
}, 1500);
refresh();
