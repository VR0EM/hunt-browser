# hunt-browser

One Brave window with all your bug bounty test accounts. You log in, your AI agent (or your own scripts) drives each account
separately.

Testing access control means switching between accounts all day: a second browser, an incognito window, another profile.
hunt-browser puts every account in its own Brave container with its own color, in one window. Your extensions, such as a password
manager, work in all of them.

![The hunt-browser window with the sidebar](docs/window.png)

> **Only test what you are allowed to test.** Use it on programs that invite you to, within their scope and rules, with accounts you
> own. If a program forbids automation, do not use `sweep` or `experiment` there.

## What it does

- **Separate logins, one window.** Every account has its own cookies and tab color. A calm sidebar shows who is who.
- **Built for an agent, with you in control.** Logging in is always done by a human. While you log in the agent is paused, and only a
  click in the sidebar lets it continue.
- **Each tool sees one account.** Playwright, your scripts or an agent get a filtered connection to that account's tabs. Other
  accounts, extensions and settings do not exist for them.
- **Compare accounts.** Send one request as A, as B and without a login, and see who gets what.
- **Experiments.** Run steps in a fixed order across accounts while listening to live streams, with controls that stop you from
  fooling yourself.
- **Scope is enforced** for every request the tool sends itself.

## Install

You need [Brave](https://brave.com/download/) 1.95 or newer and [Node.js](https://nodejs.org) 22 or newer.

```sh
git clone https://github.com/VR0EM/hunt-browser.git
cd hunt-browser
npm ci --ignore-scripts
npm link        # gives you the command hb
```

Just installed Brave? Open it once yourself first, so that macOS can ask whether you trust it.

Works on macOS, Linux and Windows. Every change is tested with a real Brave on all three; daily use so far is on macOS. On Linux you
need Brave's own package (deb or rpm): the Snap and Flatpak versions cannot reach the profile folder. Is Brave somewhere else? Set
`HUNT_BRAVE` to its program file.

## Start

```sh
hb mail you@example.com                                     # aliases become you+acme-a@example.com
hb new acme a b --url https://app.example.com --domains example.com
hb debloat on                                               # optional: hide Brave's AI, Rewards, Wallet, VPN and News
hb ui
```

Click an account with "Log in", sign up or log in, and click **Done logging in**. Then:

```sh
hb pw acme/a snapshot                  # drive the tab with any Playwright CLI command
hb net acme/a 15                       # see which API requests the app makes
hb diff acme a b GET /api/items/1 --anon --auth
hb run acme sweep a b --auth           # repeat every GET request of A's app as B
```

`hb help` lists everything. "B gets exactly the same as A" is a lead, not a finding: check that the data is private to A, and that a
route that should be closed really refuses B.

## Experiments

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

There are three outcomes:

| Outcome | Meaning |
|---|---|
| **Lead** | Something arrived that should not have. Repeat it before you report it. |
| **Closed** | Everything went as it should. |
| **Invalid** | A control failed, so the run proves nothing. |

The tool insists on controls. It refuses a plan where nobody showed that a request or stream works in the first place. It checks that
everyone is logged in before and after, and that the check itself can tell a login from no login. Every `{mark}` gets a new unique
value per run, so old data cannot look like a hit. Cleanup runs even when a step fails.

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

Try it on the built-in demo app, which has a real bug: `npm run demo`, then `hb experiment examples/access-removed.mjs`.

## Your own scripts

Put `scripts/<name>.mjs` next to `sweep.mjs` with
`export default async ({ program, accounts, flags, send, compare, Watcher, connect, print, redact }) => {}` and run it with
`hb run <program> <name> a b`.

## Proxy

`hb proxy 127.0.0.1:8080` sends all in-scope domains through Burp or Caido (import their certificate, or give `--pin`). Everything else
goes direct. If the proxy goes away, nothing reaches the target.

Does a program require a header on every request? Let a proxy add it, and list the program in a JSON file. Set `HUNT_PROGRAMS` to that
file and those programs can never skip the proxy:

```json
{ "_proxy": { "address": "127.0.0.1:8080" }, "acme": { "domains": ["example.com"], "exclude": ["status.example.com"] } }
```

## Using it with an AI agent

Any agent that can run shell commands can use `hb`. A good instruction to start with: "Use `hb help`. Never log in yourself; ask me and
use `hb login`. Show me the plan before you use `--go` or `--write`."

For other tools, `hb cdp acme/a` prints a CDP address that only shows that account. It contains a key, so keep it out of chats and
reports.

## Limits, and what to know about security

- **Browsing is not limited to the scope.** Only requests the tool sends itself are: `open`, `as`, `diff`, `run` and `experiment`.
- **The debugging port.** While Brave is open it listens on a random port on 127.0.0.1. hunt-browser filters its own connections, but
  another program on your computer that finds that port can control the whole browser, even while the agent is paused. Lock your
  password manager after logging in, and close with `hb stop`.
- **Session cookies on disk.** Brave forgets session cookies in containers when it closes. hunt-browser keeps them in
  `~/.hunt-browser/sessions.json` until the next start. That file is not encrypted. Use this browser for test accounts only.
- **Redaction is a safety net,** not a guarantee. Read a report before you send it.
- **Brave updates.** Adding a container uses the handler behind Brave's own settings page. If an update breaks that, `hb` says so and you
  can add the container by hand in `brave://settings/braveContent`.
- **Streams inside iframes and workers** are not seen by `visit`.
- `hb rm` deletes a login for good.

## How it works

Brave does not tell tools which container a tab is in, and silently opens a tab outside every container when a name is unknown. That
would make your own data look like a leak. So every container gets a marker cookie on a domain that cannot exist, and hunt-browser
checks it before every action. No marker, no action.

| File | What it does |
|---|---|
| `lib/store.mjs` | programs, accounts, scope, redaction |
| `lib/brave.mjs`, `lib/platform.mjs` | starting Brave, proxy rules, differences between systems |
| `lib/engine.mjs` | which tab belongs to which account, pausing, sessions |
| `lib/gate.mjs` | the filtered connection per account |
| `lib/service.mjs` | local service with a secret key, alive while Brave is open |
| `lib/request.mjs` | requests and streams as an account, comparing |
| `lib/experiment.mjs`, `lib/report.mjs` | experiments and their report |
| `lib/debloat.mjs` | hiding Brave's extras |
| `ext/` | the sidebar |

Your data lives in `~/.hunt-browser` (the browser profile with the logins, the account list and a log of requests without bodies).

`npm test` opens real Brave windows with a fake app and a temporary profile. It does not touch your own data.

## License

MIT. Not affiliated with Brave Software. Built together with Claude and Gemini.
