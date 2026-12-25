# Security model

hunt-browser gives an agent real control over logged-in test accounts. This page says what protects you, and what does not.

## What it does for you

- **Only a human logs in.** During a login or a pause every connection to the browser is closed. Only the sidebar can
  open them again; no command or script can.
- **One account per connection.** A tool that connects through `hb cdp` or `hb pw` sees that account's tabs and nothing else: no other
  accounts, extensions, password manager or browser settings.
- **No marker, no action.** Before every action the tool checks in the tab itself which account it belongs to.
- **Scope.** Requests the tool sends itself only go to the program's domains. Redirects to other hosts are blocked.
- **Writing is a choice.** Requests that can change data need `--write`, and experiments need `--go`.
- **A calm pace.** At most four of its own requests per second per program.
- **Local only.** The service listens on 127.0.0.1 and needs a secret key. Websites cannot reach it.

## What it does not do

- **It is no cage for a hostile agent.** An agent that can run any command on your computer runs as you: it could imitate the sidebar or
  read your files. The pause and the separation prevent mistakes and accidental access, not deliberate attacks. Do you not trust the
  agent? Run it in a separate user account or a virtual machine, and give it only the address from `hb cdp`:
  its key opens that one account and nothing else.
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

## Found a problem in hunt-browser itself?

See [SECURITY.md](../SECURITY.md).
