// The question that matters: does it find the bug, and does it stay quiet when there is none? For every kind of stream.
import test from "node:test";
import assert from "node:assert/strict";
import { app, go, plan, streams } from "./experiment-setup.mjs";

for (const [name, stream] of Object.entries(streams)) {
  test(`with the bug: a lead (${name})`, async () => {
    app.leaky = true;
    const r = await go(plan(stream));
    assert.equal(r.verdict, "lead", JSON.stringify([r.problems, r.timeline.map((e) => [e.as, e.action, e.result])]));
    assert.match(r.leads.join(), /C still received new data, \d+\.\d s after a normal request was denied/);
    const at = (f) => r.timeline.find(f).at,
      denied = at((e) => e.expect === "denied"),
      sent = r.timeline.filter((e) => e.write).at(-1).at,
      got = at((e) => e.received && !e.ok);
    assert.ok(denied < sent && sent <= got, "denied, then sent, then received");
    assert.ok(app.project.members.has("carol"), "cleanup gave access back");
  });
  test(`without the bug: closed (${name})`, async () => {
    app.leaky = false;
    const r = await go(plan(stream));
    assert.equal(r.verdict, "closed", JSON.stringify([r.problems, r.leads]));
    assert.deepEqual(r.leads, []);
    assert.ok(!r.notes.some((n) => /Nobody else/.test(n)));
  });
}
