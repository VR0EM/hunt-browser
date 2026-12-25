# Experiments

Some bugs only show up in the right order: C opens a live stream, A removes C, A changes something. Does C still get it?

```js
export default {
  title: "Does C still receive updates after A removes C from the project?",
  program: "acme",
  session: "GET /api/me",
  steps: [
    { as: "a", request: "GET /api/projects/1" },
    { as: "a", stream: "/api/projects/1/events" },
    { as: "c", stream: "/api/projects/1/events" },
    { as: "a", request: "PUT /api/projects/1", json: { text: "{mark1}" } },
    { as: "c", receives: "{mark1}" },
    { as: "a", request: "DELETE /api/projects/1/members/c" },
    { as: "c", request: "GET /api/projects/1", expect: "denied", within: 10 },
    { as: "a", request: "PUT /api/projects/1", json: { text: "{mark2}" } },
    { as: "a", receives: "{mark2}" },
    { as: "c", mustNotReceive: "{mark2}", within: 60 },
  ],
  cleanup: [{ as: "a", request: "PUT /api/projects/1/members/c" }],
};
```

## Running one

`hb experiment file.mjs` shows the plan and sends nothing. `hb experiment file.mjs --go` runs it:

```text
15:27:02.831   a  DELETE /api/projects/1/members/c               200
15:27:03.081   c  GET /api/projects/1                            403
15:27:03.332   a  PUT /api/projects/1                            200
15:27:03.354   a  Receives MARK2-ce127340                        as expected
15:27:03.354   c  Receives MARK2-ce127340                        data delivered   SHOULD NOT HAPPEN

Lead: Step 11: C still received new data, 0.3 s after a normal request was denied.
```

You also get `report.md` with a timeline, the controls and the steps to reproduce, with tokens and email addresses removed.

## Outcomes

| Outcome | Meaning |
|---|---|
| **Lead** | Something arrived that should not have. Repeat it before you report it. |
| **Closed** | Everything went as it should. |
| **Invalid** | A control failed, so the run proves nothing. |

## Controls

The tool insists on controls. It refuses a plan where nobody showed that a request or stream works in the first place. It checks that
everyone is logged in before and after, and that the check itself can tell a login from no login. Every `{mark}` gets a new unique
value per run, so old data cannot look like a hit. Cleanup runs even when a step fails.

## Steps

| Step | What it does |
|---|---|
| `request` | Sends a request. `expect`: `"ok"` (default), `"denied"` (401, 403, 404) or a status. Also `contains`, `lacks`, `within`, `json`, `body`, `headers` |
| `stream` | Opens a streaming response (server-sent events or any other streaming fetch) and keeps reading |
| `socket` | Opens a WebSocket; `say` is a list of messages to send first |
| `visit` + `watch` | Opens a page and listens to the streams the app itself opens, by a part of their address |
| `receives` / `mustNotReceive` | Waits for a text on that account's streams, at most `within` seconds |
| `wait` | Waits a number of seconds |

Add `auth: true` to the experiment to send the login headers the app itself uses. A POST that only reads (GraphQL queries) needs
`readOnly: true`. That is your promise; the tool cannot check it.

## Try it

Try it on the built-in demo app, which has a real bug: `npm run demo`, then `hb experiment examples/access-removed.mjs`.
