# Changelog

## 0.1.0 (unreleased)

First version.

- One Brave window with a container per test account, a sidebar, and login and pause under human control
- `hb` command line, and a filtered connection per account for Playwright and other tools
- Compare a request between accounts (`diff`, `sweep`), also when fields are missing or a list has another order
- `sweep` checks that everyone is logged in, before and after, and lists the requests it did not test
- Experiments across accounts with live streams, controls and a report
- Proxy per scope, with mandatory proxies for programs that need one
- `hb debloat` hides Brave's extras in this profile
- Works on macOS, Linux and Windows
