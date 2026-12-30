<div align="center">

<img src="ext/icon.svg" width="72" height="72" alt="">

# hunt-browser

**All your bug bounty test accounts in one Brave window, for you and your AI agent.**

[![test](https://github.com/VR0EM/hunt-browser/actions/workflows/test.yml/badge.svg)](https://github.com/VR0EM/hunt-browser/actions/workflows/test.yml)
![Runs on macOS, Linux and Windows](https://img.shields.io/badge/runs%20on-macOS%2C%20Linux%2C%20Windows-545c69)
[![MIT license](https://img.shields.io/badge/license-MIT-545c69)](LICENSE)

[Website](https://vr0em.github.io/hunt-browser/) &nbsp;&nbsp; [Install](#install) &nbsp;&nbsp; [Experiments](docs/experiments.md) &nbsp;&nbsp; [Security model](docs/security.md)

</div>

![A human logs in to account c, an agent works as a, and c still gets updates after losing access](docs/demo.gif)

<p align="center"><sub>The real tool with the fake app from this repo. <a href="https://vr0em.github.io/hunt-browser/">Watch it in full quality</a></sub></p>

Testing access control means switching between accounts all day: a second browser, an incognito window, another profile.
hunt-browser puts every account in its own Brave container with its own color, in one window. You log in; your AI agent or your own
scripts drive each account separately.

- **Separate logins, one window.** Every account has its own cookies and tab color. A small sidebar shows who is who.
- **You stay in control.** Logging in is always done by a human. The agent is paused meanwhile, and only a click in the sidebar lets it
  continue.
- **Each tool sees one account.** Playwright, a script or an agent gets a filtered connection to that account's tabs. Other accounts,
  extensions and settings do not exist for it.
- **Compare accounts.** Send one request as A, as B and without a login, and see who gets what.
- **Experiments.** Run steps in a fixed order across accounts while listening to live streams, with controls against false results.
- **Scope is enforced** for every request the tool sends itself.

It uses its own Brave profile in `~/.hunt-browser`, so your normal Brave stays as it is. Install the extensions you need there once,
such as a password manager, and they work in every account.

> [!IMPORTANT]
> **Only test what you are allowed to test.** Use it on programs that invite you to, within their scope and rules, with accounts you
> own. If a program forbids automation or AI, that also counts for `sweep`, `record`, `experiment` and an agent that uses `hb pw`.
> Check every lead by hand before you report it.

## Install

You need [Brave](https://brave.com/download/) 1.95 or newer and [Node.js](https://nodejs.org) 22 or newer.

```sh
git clone https://github.com/VR0EM/hunt-browser.git
cd hunt-browser
npm ci --ignore-scripts
npm link        # gives you the command hb
```

Does `npm link` ask for more rights? Skip it and write `node hb.mjs` instead of `hb`. If PowerShell refuses to run `hb`, use `hb.cmd`.

Just installed Brave? Open it once yourself first, so that macOS can ask whether you trust it.

Works on macOS, Linux and Windows. Every change is tested with a real Brave on all three; daily use so far is on macOS. On Linux you
need Brave's own package (deb or rpm): the Snap and Flatpak versions cannot reach the profile folder. If Brave is installed somewhere
else, set `HUNT_BRAVE` to the path of its program file.

## Start

```sh
hb mail you@example.com                                     # optional: aliases like you+acme-a@example.com
hb new acme a b --url https://app.example.com --domains example.com
hb debloat on                                               # optional: hide Brave's AI, Rewards, Wallet, VPN and News
hb ui
```

List more domains with a comma: `--domains example.com,example.org`. Subdomains are included.

Click account a in the sidebar, sign up or log in, and click **Done logging in**. Do the same for b. Then:

```sh
hb pw acme/a snapshot                  # drive the tab with any Playwright CLI command
hb net acme/a --reload                 # see which API requests the app makes
hb diff acme a b GET /api/items/1 --anon --auth
hb run acme sweep a b --auth           # repeat what A's app asks when it loads, as B
hb run acme record a b --auth          # click through A's app yourself, then repeat all of that as B
```

`diff`, `sweep` and `record` compare what is in the answers, so a missing field or another order does not hide a leak:

| Sign | Meaning |
|---|---|
| `!` | B gets A's data |
| `?` | B gets a part of it, or something that looks like it. Compare by hand |
| `=` | Without a login you get it too (with `--anon`): meant for everyone, or open by mistake |
| `~` | B is probably meant to get it (only `sweep` and `record`) |

`~` keeps colleagues in the same team from filling the list. It needs two things: the server itself told B about every id in the request,
in an answer to a question that names nobody ("which teams am I in?"), and there is nothing new in the answer or B's own app asks the
same. A stranger, a password or token, and anything `hb` cannot follow keep their `!`. All of `~` is still listed by name: something that
B's role should not open is a lead too, certainly when you opened that page as B yourself.

`sweep` only knows what the app asks when it loads. With `record` you decide what gets tested: open an order, a team, a setting, and
press Enter when you are done. An agent can do the clicking too: `--for 60` records for a minute.

Both first check that everyone is logged in, and again at the end: without that, "refused" proves nothing. They find a request for that
themselves, or use the one you give with `--session /api/me`.

They only repeat what reads: GET requests and GraphQL queries. A GraphQL mutation is never repeated. Many apps only send the name of a
stored query; `hb` then looks in the scripts the app has loaded to see what it does, and leaves it out when that is not clear. You get
a list of what was left out. For a GraphQL query that gives a `!` or `?` you also get the command to repeat it by hand; the question
itself is kept in `~/.hunt-browser/requests`.

What they find is kept: `hb results acme` lists the runs, `hb results acme/3` shows one, and `hb results acme/3 7` shows who got what in
result 7, without asking the app again (`--full` shows the answers).

Each of them is a lead, not a finding: check by hand that the data really belongs to A alone. No sign is no proof that all is well
either. `hb help` lists everything.

## Experiments

Some bugs only show up in the right order: C opens a live stream, A removes C, A changes something. Does C still get it? Describe the
steps in a small file, look at the plan with `hb experiment file.mjs`, and run it with `--go`:

```text
15:27:02.831   a  DELETE /api/projects/1/members/c               200
15:27:03.081   c  GET /api/projects/1                            403
15:27:03.332   a  PUT /api/projects/1                            200
15:27:03.354   a  Receives MARK2-ce127340                        as expected
15:27:03.354   c  Receives MARK2-ce127340                        data delivered   SHOULD NOT HAPPEN

Lead: Step 11: C still received new data, 0.3 s after a normal request was denied.
```

You also get a report with a timeline, the controls and the steps to reproduce. A run whose controls fail is called "invalid",
never "closed". See [docs/experiments.md](docs/experiments.md).

Try it without touching anyone's server: `npm run demo` starts a fake app with a real bug. Then run
`hb experiment examples/access-removed.mjs --go` in a second terminal.

## Your own scripts

Put `scripts/<name>.mjs` next to `sweep.mjs` with
`export default async ({ program, accounts, flags, send, compare, sign, checkLogins, Watcher, connect, print, redact }) => {}` and run it with
`hb run <program> <name> a b`. `lib/index.mjs` lists everything it gets. From a program of your own:
`import { account, send } from "hunt-browser"`, then `await send(account("acme/a"), "/api/me")`.

## Proxy

`hb proxy 127.0.0.1:8080` sends all in-scope domains through Burp or Caido and leaves everything else alone. If the proxy stops,
requests to the target fail instead of going around it.

Import the proxy's certificate in this Brave profile, or let Brave accept only that certificate with `--pin`. That is the SHA-256 of
its public key:

```sh
openssl x509 -inform der -in cacert.der -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64
```

Does a program require a header on every request? `hb rules acme --header "X-Name: you"` adds it to the requests `hb` sends itself, but not
to what the app asks in its tab. For all of them, let a proxy add it, and list the program in a JSON file. Set `HUNT_PROGRAMS` to that
file before your first `hb` command, and those programs can never skip the proxy. You still create their accounts, without `--domains`:
`hb new acme a b --url https://app.example.com`.

```json
{ "_proxy": { "address": "127.0.0.1:8080" }, "acme": { "domains": ["example.com"], "exclude": ["status.example.com"] } }
```

## Using it with an AI agent

**With MCP.** AI programs that speak the Model Context Protocol get `hb` as tools of their own. For Claude Code:

```sh
claude mcp add --scope user hunt-browser -- hb mcp
```

Other programs want a command and its arguments: `hb` and `mcp`. Without `npm link`, use `node` and `/path/to/hunt-browser/hb.mjs mcp`.

First read the program's rules yourself and note what they say. Without that yes, the AI gets nothing done there:

```sh
hb rules acme --automation yes --rate 2 --header "X-Bug-Bounty: yourname"
```

Then ask, for example: "Record in acme/a while you open a project and its settings, and tell me what acme/b gets of it." The AI can look at
pages, click, record, compare and look back at results. It can do a whole series of steps in one call, also together with the comparison:
"sweep acme/a against acme/b over the pages orders, team and settings". Pages come in short lines, and after a click only with what changed,
so that it stays quick and cheap. It cannot log in, read cookies, or send a request of its own that writes, and
addresses it gives must be inside the scope. Its clicks in the app are real, though.

**Following along.** The sidebar shows what the AI does while it happens, with what you did there yourself. Click a recording or a sweep to
see what it found. Later, or in a terminal: `hb log acme`, and `hb log --follow` to keep watching.

**With a shell.** Any agent that can run commands can use `hb` itself. A good instruction to start with: "Use `hb help`. Never log in
yourself; ask me and use `hb login`. Stay inside the program's scope, also with `hb pw`. Show me the plan before you use `--go` or
`--write`."

For other tools, `hb cdp acme/a` prints a CDP URL that only shows that account. It contains a key, so keep it out of chats and
reports.

## Before you use it

- **Browsing is not limited to the scope.** That includes clicks and pages through `hb pw` and `hb cdp`. Only the addresses you give to
  `hb` itself are checked.
- **Use it for test accounts only.** Session cookies are kept in an unencrypted file on your disk from closing Brave until the
  account is opened again.
- **Lock your password manager after logging in.** Another program on your computer could find Brave's debugging port.
- **Read every report before you send it.** Tokens and email addresses are removed automatically, but that is a safety net.

The full list is in [docs/security.md](docs/security.md).

## Learn more

- [Experiments](docs/experiments.md): every step, outcome and control
- [Security model](docs/security.md): what protects you and what does not
- [How it works](docs/how-it-works.md): the parts, and why this is not just an extension
- [Contributing](CONTRIBUTING.md) and [changelog](CHANGELOG.md)

## License

MIT. Not affiliated with Brave Software. Built together with Claude and Gemini.
