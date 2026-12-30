# How it works

```text
you ── sidebar ──┐
                 ├── service (127.0.0.1, secret key) ── Brave ── container a, b, c
agent ── hb ─────┘        └── gate: one account per connection
```

A small service starts with Brave and stops with it. It holds the only connection to the browser. Everything else goes through it.

Losing that connection does not mean Brave was closed: Chromium drops every connection when a Mac or Windows computer goes to sleep. The
service then connects again. If the service itself is gone, the next `hb` command starts a new one that takes over the open window, on
the same port and with the same key, so the sidebar keeps working. A paused window stays paused.

## Knowing which account a tab belongs to

Brave does not tell tools which container a tab is in, and silently opens a tab outside every container when a name is unknown. That
would make your own data look like a leak. So every container gets a marker cookie on a domain that cannot exist
(`hunt-browser.invalid`, never sent anywhere), signed with a key that never leaves your computer.
hunt-browser reads it before it opens, uses or hands out a tab.

## Why not just an extension?

The sidebar is an extension, but it cannot do the job alone. We tested what an ordinary extension can do with Brave's containers (Brave
1.101, December 2026):

| | Extension alone | hunt-browser |
|---|---|---|
| Create a container for an account | No, there is no API | Yes |
| Open the first tab in a container | No, a new tab lands outside every container | Yes |
| Open another tab in the same container | Yes, by duplicating a tab | Yes |
| See which container a tab is in | Not directly; only through our marker, with the debugger permission | Yes |
| Read the login cookies of a container | Not through the cookies API | Yes |
| Let an agent or a script connect | Only with a separate local program | Yes |
| Hide your other tabs and accounts from the agent | No, it runs inside your browser | Yes |

## Files

| File | What it does |
|---|---|
| `lib/store.mjs` | programs, accounts, scope, redaction |
| `lib/brave.mjs`, `lib/platform.mjs` | starting Brave, proxy rules, differences between systems |
| `lib/engine.mjs` | which tab belongs to which account, pausing, sessions |
| `lib/gate.mjs` | the filtered connection per account |
| `lib/service.mjs` | local service with a secret key, alive while Brave is open |
| `lib/client.mjs` | how `hb` and scripts talk to that service |
| `lib/cdp.mjs` | the connection to the browser |
| `lib/request.mjs`, `lib/verdict.mjs` | requests as an account, comparing the answers |
| `lib/normal.mjs` | what an account is probably meant to get, and which requests go first |
| `lib/graphql.mjs`, `lib/appcode.mjs` | which GraphQL requests only read, also according to the app's own code |
| `lib/session.mjs` | is everyone logged in? |
| `lib/replay.mjs` | repeating what the app asked as the others, for `sweep` and `record` |
| `lib/record.mjs`, `lib/runs.mjs` | following what the app asks; keeping what was found |
| `lib/activity.mjs` | what happened, in words, for the sidebar and `hb log` |
| `lib/mcp.mjs`, `lib/tools.mjs` | the Model Context Protocol, and what an AI program can do with it |
| `lib/worker.mjs`, `lib/watcher.mjs`, `lib/stream.mjs` | tabs for our own requests, following the app, live streams |
| `lib/playwright.mjs` | the Playwright CLI, per account |
| `lib/page.mjs` | a page in short lines, or only what changed on it, for an AI program |
| `lib/experiment.mjs`, `lib/report.mjs` | experiments and their report |
| `lib/debloat.mjs` | hiding Brave's extras |
| `ext/` | the sidebar |

Your data lives in `~/.hunt-browser`: the browser profile with the logins, the account list, a log of requests without bodies,
the reports of experiments, the GraphQL queries that `sweep` or `record` pointed out, and the session cookies of accounts that were not
opened since Brave was closed.
