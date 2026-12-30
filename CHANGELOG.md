# Changelog

## 0.1.0 (unreleased)

First version.

- One Brave window with a container per test account, a sidebar, and login and pause under human control
- `hb` command line, and a filtered connection per account for Playwright and other tools
- Compare a request between accounts (`diff`, `sweep`, `record`), also when fields are missing or a list has another order
- What a colleague in the same team is probably meant to get is listed apart (`~`), so that it does not hide a leak
- `record`: click through the app as one account, then repeat all of that as the others
- GraphQL queries are compared too, also stored ones when the app's own code says that they only read. Mutations are never repeated
- `sweep` and `record` check that everyone is logged in, before and after, and list the requests they did not test
- `hb mcp` gives AI programs their own tools: look, click, record, compare and look back
- An AI program needs few calls and little text: several steps at once, also together with a comparison, pages in short lines, and after a
  step only what changed. It waits until a page is ready
- See what the AI, `hb` and you did: live in the sidebar, and with `hb log`
- `hb results`: what `sweep` and `record` found is kept
- `hb rules`: note what a program allows. A no stops everything automated; pace and a required header are kept to
- Experiments across accounts with live streams, controls and a report
- Proxy per scope, with mandatory proxies for programs that need one
- `hb debloat` hides Brave's extras in this profile
- Works on macOS, Linux and Windows
