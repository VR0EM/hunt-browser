# Experiments

Some bugs only show up in the right order: C opens a live stream, A removes C, A changes something. Does C still get it?

```js
export default {
  title: "Does C still receive updates after A removes C from the project?",
  program: "acme",
  session: "GET /api/me",
  steps: [
    { as: "a", request: "GET /api/projects/1" },
    { as: "c", request: "GET /api/projects/1" },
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

You also get `report.md` with a timeline, the controls and the steps to reproduce, and the same data in `timeline.json`. Tokens and
email addresses are removed from both. They go to `~/.hunt-browser/experiments/`, or to the folder you give with `--out`.

## Outcomes

| Outcome | Meaning |
|---|---|
| **Lead** | Something arrived that should not have. Repeat it before you report it. |
| **Closed** | Everything went as it should. |
| **Invalid** | A control failed, so the run proves nothing. |

## Controls

The tool insists on controls. It refuses a plan where nobody showed that a request or stream works in the first place. It checks that
everyone is logged in before and after, and that the check itself can tell a login from no login. Every `{mark}` gets a new unique
value per run, so old data cannot look like a hit. Once a step may have changed something, cleanup
always runs, also when a later step fails or you press Ctrl-C.

## Steps

| Step | What it does |
|---|---|
| `request` | Sends a request. Options: `json` or `body`, `headers`, `expect`, `contains`, `lacks`, `within` |
| `stream` | Opens a streaming response (server-sent events or any other streaming fetch) and keeps reading |
| `socket` | Opens a WebSocket. `say` is a list of messages to send first |
| `visit` + `watch` | Opens a page and listens to the streams the app itself opens, by a part of their address |
| `receives` / `mustNotReceive` | Waits for a text on that account's streams, at most `within` seconds (10 and 30 by default) |
| `wait` | Waits a number of seconds |

`expect` is one of:

- `"ok"` (default): any 2xx status.
- `"denied"`: 401, 403 or 404, or a redirect that the allowed account does not get. Some APIs, such as GraphQL, refuse with status 200.
  Add `lacks: "text"` then, and `contains: "text"` to the earlier request that works.
- a status number.

With `within`, a request that only reads is repeated until it does what you expect, for at most that many seconds. Every step can have a
`note`, and the experiment an `object`: a short description. Both end up in the report.

Add `auth: true` to the experiment to send the login headers the app itself uses. A POST that only reads (a GraphQL query), or a
WebSocket message that only subscribes, needs `readOnly: true`. That is your promise; the tool cannot check it.

## Try it

The built-in demo app has a real bug. Start it with `npm run demo` and run this in a second terminal:

```sh
hb experiment examples/access-removed.mjs --go
```

The demo adds the accounts `demo/a` and `demo/c`. Remove them with `hb rm demo/a --yes` and `hb rm demo/c --yes`.
