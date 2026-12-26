// Plays the recorded clips with what happens in them, and draws a recorded experiment. All data comes from demo/record.mjs.
const $ = (s) => document.querySelector(s),
  $$ = (s) => [...document.querySelectorAll(s)],
  calm = matchMedia("(prefers-reduced-motion: reduce)"),
  { clips, runs, diff = "" } = await (await fetch("media/demo.json")).json();

// ---- the videos ----
const video = $("#video"),
  chapters = $$("[data-clip]"),
  WHO = { you: "You", agent: "Agent", result: "Result" };
let clip = "login",
  stopped = calm.matches; // the visitor does not want it to play by itself

function describe() {
  const { cues } = clips[clip],
    c = cues.findLast((x) => x.at <= video.currentTime) || cues[0],
    p = $("#caption");
  if (p.lastElementChild.textContent !== c.text) {
    p.className = c.who;
    p.firstElementChild.textContent = WHO[c.who];
    p.lastElementChild.textContent = c.text;
  }
  const { fronts = [] } = clips[clip];
  $("#hero").dataset.account = fronts.findLast((x) => x.at <= video.currentTime)?.account || "a";
  chapters.find((b) => b.dataset.clip === clip).style.setProperty("--done", video.currentTime / (video.duration || 1));
}
function choose(name) {
  clip = name;
  video.poster = `media/${name}.webp`;
  video.src = `media/${name}.mp4`;
  for (const b of chapters) {
    b.setAttribute("aria-pressed", b.dataset.clip === name);
    b.style.setProperty("--done", 0);
  }
  describe();
}
const play = () => video.play().catch(() => {}); // a browser may refuse; the button stays
for (const b of chapters)
  b.onclick = () => {
    stopped = false;
    choose(b.dataset.clip);
    play();
  };
$("#play").onclick = () => {
  stopped = !video.paused;
  if (stopped) video.pause();
  else play();
};
video.onplay = video.onpause = () => ($("#play").textContent = video.paused ? "Play" : "Pause");
video.ontimeupdate = describe;
video.onended = () => {
  const names = Object.keys(clips);
  choose(names[(names.indexOf(clip) + 1) % names.length]);
  if (!calm.matches) play();
};
new IntersectionObserver(
  ([e]) => {
    if (e.isIntersecting && !stopped) play();
    else if (!e.isIntersecting) video.pause();
  },
  { threshold: 0.35 },
).observe(video);
describe();

// ---- the experiment ----
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
};
const VERDICT = {
  found: "C still received new data, 0.3 s after a normal request was denied.",
  fixed: "Closed: the server ended the stream, and nothing arrived in the 20 seconds after.",
};
function words(e) {
  if (e.received)
    return [e.ok ? `Receives ${e.action.split(/[ -]/)[1]}` : "Still receives MARK2", e.ok ? "" : "Should not happen"];
  if (e.action.startsWith("opens")) return ["Opens a live stream"];
  if (e.action.startsWith("Stream ended")) return ["Stream closed by the server"];
  if (e.action.startsWith("Listened")) return ["MARK2 never arrives", "As it should be"];
  if (e.action.startsWith("DELETE")) return ["Removes C", "DELETE members/c"];
  if (e.action.startsWith("PUT")) return [`Writes ${/MARK\d/.exec(e.action)[0]}`];
  return [e.result === "403" ? "Is denied" : "Can read the project", `GET, ${e.result}`];
}
let timers = [];
function draw(name, animate) {
  timers.forEach(clearTimeout);
  timers = [];
  const list = el("ol"),
    stream = { a: "", c: "" },
    head = el("div", "head");
  head.append(el("span"), el("span", "", "A, owner"), el("span", "", "C, member"));
  let wait = 0,
    last = 0,
    removed = false;
  const events = runs[name].filter((x) => x.as);
  for (const [i, e] of events.entries()) {
    const li = el("li"),
      time = el("time", "", `${(e.ms / 1000).toFixed(2)} s`);
    li.append(time);
    for (const who of ["a", "c"]) {
      const mine = e.as === who,
        opens = mine && e.action.startsWith("opens"),
        ends = mine && e.action.startsWith("Stream ended"),
        cell = el("div", `cell lane-${who}`);
      cell.classList.toggle("event", mine);
      if (opens) stream[who] = "live";
      if (stream[who]) cell.classList.add(opens ? "opened" : ends ? "ended" : stream[who]);
      if (ends) stream[who] = "";
      if (mine) {
        const [what, more] = words(e);
        cell.classList.toggle("bad", e.ok === false);
        const text = el("div", events[i + 1]?.as === who ? "words tight" : "words");
        text.append(el("span", "", what));
        if (more) text.append(el("small", "", more));
        cell.append(text);
      }
      li.append(cell);
    }
    if (e.action.startsWith("DELETE")) removed = true;
    if (removed && name === "found") stream.c = "leak"; // from the next row on
    list.append(li);
    wait += Math.min(Math.max((e.ms - last) * 1.5, 120), 700);
    last = e.ms;
    if (animate) timers.push(setTimeout(() => li.classList.add("on"), wait));
    else li.classList.add("on");
  }
  $("#lanes").replaceChildren(head, list);
  const tell = () => ($("#verdict").textContent = VERDICT[name]);
  if (animate) {
    $("#verdict").textContent = "";
    timers.push(setTimeout(tell, wait + 300));
  } else tell();
}
for (const b of $$("[data-run]"))
  b.onclick = () => {
    for (const x of $$("[data-run]")) x.setAttribute("aria-pressed", x === b);
    draw(b.dataset.run, !calm.matches);
  };
draw("found", false);
if (!calm.matches) {
  const seen = new IntersectionObserver(
    ([e]) => {
      if (!e.isIntersecting) return;
      seen.disconnect();
      draw($("[data-run][aria-pressed=true]").dataset.run, true);
    },
    { threshold: 0.25 },
  );
  seen.observe($("#lanes"));
}

// ---- a comparison, as hb prints it ----
const LIGHT = { a: "var(--a)", b: "var(--b)" };
$("#diff").append(
  el("span", "soft", "$ "),
  "hb diff acme a b GET /api/invoices/1\n",
  ...diff
    .trimEnd()
    .split("\n")
    .flatMap((l) => {
      const m = /^ ([ab]) (.*)/.exec(l);
      if (!m) return [el("span", l.startsWith("  GET") ? "soft" : "", `${l}\n`)];
      const who = el("span", "who", m[1]);
      who.style.background = LIGHT[m[1]];
      return [who, " ", el(m[2].includes("!") ? "strong" : "span", "", `${m[2].trim()}\n`)];
    }),
);

// ---- copy the commands ----
$("#copy").onclick = async () => {
  try {
    await navigator.clipboard.writeText($("#commands").textContent);
    $("#copy").textContent = "Copied";
  } catch {
    getSelection().selectAllChildren($("#commands"));
    $("#copy").textContent = "Selected";
  }
  setTimeout(() => ($("#copy").textContent = "Copy"), 1600);
};
