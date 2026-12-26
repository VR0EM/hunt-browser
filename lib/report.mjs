// Turns a finished experiment into a short, redacted report. Times are UTC. Response bodies are never stored.
import { redact } from "./store.mjs";

const EMAIL = /[\w.%+-]+@[\w-]+(\.[\w-]+)+/g;
/** Without tokens and email addresses. */
export const clean = (s) => redact(s).replace(EMAIL, "[email]");
const cell = (s) =>
  clean(s)
    .replace(/\|/g, "\\|")
    .replace(/\s*\n\s*/g, " ");
const time = (at) => new Date(at).toISOString().slice(11, 23);
const HEAD = {
  lead: "Lead: something happened that should not",
  closed: "Closed: everything went as it should",
  invalid: "Invalid: this run proves nothing",
};

/** The request of a step, with its body, for the reproduction list. */
function detail(s) {
  if (s.request)
    return `\`${s.request}\`${s.json !== undefined ? ` with body \`${JSON.stringify(s.json)}\`` : s.body !== undefined ? ` with body \`${s.body}\`` : ""}`;
  if (s.stream) return `open and keep reading the stream \`${s.stream}\``;
  if (s.socket) return `open the WebSocket \`${s.socket}\` and keep listening`;
  if (s.visit) return `open the page \`${s.visit}\` and keep it open (stream \`${s.watch}\`)`;
  if (s.receives) return `the stream delivers \`${s.receives}\``;
  if (s.mustNotReceive) return `watch the stream for \`${s.mustNotReceive}\``;
  return `wait ${s.wait} seconds`;
}

export function report(r) {
  const out = [],
    line = (s = "") => out.push(s),
    who = (l) => (l ? l.toUpperCase() : "");
  line(`# ${clean(r.title)}`);
  line();
  line(`**${HEAD[r.verdict]}**`);
  line();
  for (const x of [...r.leads, ...(r.verdict === "invalid" || r.leads.length ? r.problems : [])]) line(`- ${clean(x)}`);
  if (r.leads.length || r.problems.length) line();
  line("## Proof");
  line();
  line(
    `Accounts: ${r.accounts.map((a) => `${who(a.label)}${a.role ? ` (${clean(a.role)})` : ""}`).join(", ")}. All are our own test accounts.${r.object ? ` Object: ${clean(r.object)}.` : ""}`,
  );
  line();
  line(
    `${new Date(r.started).toISOString().slice(0, 10)}, times in UTC from one clock. Requests show when they were sent, stream data when it arrived.`,
  );
  line();
  line("| Time | Account | Action | Result |");
  line("|---|---|---|---|");
  for (const e of r.timeline.filter((x) => x.kind === "step")) {
    const wrong = e.ok === false,
      result = cell(e.result);
    line(`| ${time(e.at)} | ${who(e.as)} | ${cell(e.action)} | ${wrong ? `**${result}**` : result} |`);
  }
  line();
  const controls = r.timeline.filter((x) => x.kind === "control");
  line("## Controls");
  line();
  for (const c of controls) line(`- ${c.ok ? "Passed" : "FAILED"}: ${clean(c.action)}, ${clean(c.result)}.`);
  const got = r.timeline.filter((x) => x.received && x.ok);
  for (const g of got) line(`- Passed: ${who(g.as)}'s stream delivered ${clean(g.step.receives)}, so the stream works.`);
  line(
    `- The session check (\`${clean(r.session)}\`) was also sent without a login and gave a different answer.`.replace(
      /^.*$/,
      (s) => (controls[0]?.ok ? s : "- The session check could not show who is logged in."),
    ),
  );
  line();
  line("## Steps to reproduce");
  line();
  r.steps.forEach((s, i) =>
    line(`${i + 1}. ${s.as ? `${who(s.as)}: ` : ""}${clean(detail(s))}${s.note ? ` (${clean(s.note)})` : ""}`),
  );
  line();
  if (r.notes.length) {
    line("## Before you report this");
    line();
    for (const n of r.notes) line(`- ${clean(n)}`);
    line();
  }
  return out.join("\n");
}
