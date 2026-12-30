# Security model

hunt-browser gives an agent real control over logged-in test accounts. This page says what protects you, and what does not.

## What it does for you

- **Only a human logs in.** During a login or a pause every connection to the browser is closed. Only the sidebar can
  open them again; no command or script can. A pause always wins, also when the browser is still starting or connecting.
- **One account per connection.** A tool that connects through `hb cdp` or `hb pw` sees that account's tabs and nothing else: no other
  accounts, extensions, password manager, browser settings or files. Only commands on a fixed list get through. A tab that goes to a
  settings page, an extension or a file is taken away from the tool before that page opens. Scripts it left waiting do not run there, and
  answers that were still on their way are thrown away.
  Uploads can only come from `~/.hunt-browser/uploads`, and pasting from your clipboard with the keyboard is refused.
- **No marker, no action.** When a tool connects to a tab, hunt-browser reads in the tab itself which account it belongs to. The marker is
  signed, so one account cannot pretend to be another.
- **Scope.** Requests the tool sends itself only go to the program's domains. Redirects to other hosts are blocked.
- **Writing is a choice.** Requests that can change data need `--write`, and experiments need `--go`. A GraphQL request only counts as
  reading when its whole text is there and holds nothing but queries, or when it is a stored query and the app's own code calls it a query.
- **Slow on purpose.** Each command sends at most four requests per second to a program, or fewer with `hb rules <program> --rate`.
- **The program's rules.** After `hb rules <program> --automation no`, `run`, `pw`, `experiment --go` and all MCP tools that touch the app
  refuse. The MCP tools also refuse as long as nobody has noted a yes.
- **Fewer possibilities over MCP.** An AI that only has the tools of `hb mcp` cannot run code in a page, read cookies or storage, upload, or
  send a request of its own that writes. Text from the website is marked as such, so that the AI does not take it for an instruction.
- **Local only.** The service listens on 127.0.0.1 and needs a secret key. Websites cannot reach it.

## What it does not do

- **It is no cage for a hostile agent.** An agent that can run any command on your computer runs as you: it could imitate the sidebar or
  read your files. The pause and the separation prevent mistakes and accidental access, not deliberate attacks. If you do not trust
  the agent, run it in a virtual machine and forward only the service's port (the one in the address from `hb cdp`) to the same port on
  127.0.0.1 there. The key in that address opens one account and nothing else. A separate user account on the same computer is not
  enough: it can still reach the debugging port, see below.
- **Browsing is not limited to the scope.** Once a tab is open, you, Playwright (`hb pw`) and other tools (`hb cdp`) can go anywhere on
  the web. The scope check covers the requests of `as`, `diff`, `run` and `experiment`, with their redirects, and the address you give to
  `open`, `login` and `visit`, without the redirects that page makes.
- **Extensions inside a page.** What a password manager does inside a page of the account, such as filling in a form, is visible to a tool
  that is connected to that page. During a login nothing is connected.
- **The debugging port.** While Brave is open it listens on a random port on 127.0.0.1. Web pages cannot reach it, but another program
  on your computer that finds it can control the whole browser, even while the agent is paused. Lock your password manager after logging
  in, and close with `hb stop`.
- **The bar at the top of Brave.** "You are using an unsupported command-line flag: --host-resolver-rules" is Brave's standard text for such
  options. This one is ours: it keeps web pages away from the debugging port. You can close the bar.
- **Other users of the same computer.** While Playwright connects, the address with the key of that one account is visible in the list of
  running programs.
- **Session cookies on disk.** Brave forgets session cookies in containers when it closes. hunt-browser keeps them in
  `~/.hunt-browser/sessions.json` until that account is opened again. That file is not encrypted. Use this browser for test accounts only.
- **The service's key on disk.** While Brave is open, the key of the service is in `~/.hunt-browser`, readable only by you. Whoever can read
  your files can use it. The sidebar never sends its key: it signs its questions and checks that the answers are signed too. It changes when you open Brave again after `hb stop`; `hb restart` keeps it.
- **"Only reads" is what the request says.** `sweep` and `record` repeat GET requests and GraphQL queries. An app that changes something on
  such a request, such as marking a message as read, does that for the other accounts too.
- **Stored queries go by their name.** What the app's code says about a name decides whether `sweep` and `record` repeat it. If the server
  does something else under that name, `hb` cannot tell. With `--reads` you make that promise yourself.
- **Saved GraphQL queries.** `sweep` and `record` keep the queries they point out in `~/.hunt-browser/requests`, readable only by you. They
  hold everything the app sent along, such as ids, and are not redacted.
- **What `record` misses.** The first requests of a tab that opens during the recording, requests from iframes on another site and from
  workers, and pages the server builds itself.
- **Saved results.** `sweep`, `record` and the MCP tools keep answers that deserve a look in `~/.hunt-browser/runs`, readable only by you
  and redacted. They hold data of your test accounts, and of others if the app leaks that. Delete the folder of a program when you are done.
- **What the activity list shows.** Everything done through `hb` and its MCP tools, and your clicks in the sidebar. Not what another tool does
  through `hb cdp`, or what you click in the app yourself. It is kept in `~/.hunt-browser/activity.jsonl`, readable only by you, with tokens
  removed, but with what was typed into the app. An agent that can run commands could change that file.
- **A marked text can still persuade.** A page can try to give an AI orders. The marks help, but do not make that impossible. Clicks over MCP
  can also change data, or lead outside the scope: look along, and pause when in doubt.
- **A noted yes is only a note.** An agent that can run commands can also run `hb rules`.
- **Redaction is a safety net,** not a guarantee. Read a report before you send it.
- **Brave updates.** Adding a container uses the handler behind Brave's own settings page. If an update breaks that, `hb` says so and you
  can add the container by hand in `brave://settings/braveContent`.
- **A command sent at the very moment you open a settings page** in a tab of the account may still run there. The tool gets no answer.
- **Streams inside iframes and workers** are not seen by `visit`.
- `hb rm` deletes a login for good.

## Found a problem in hunt-browser itself?

See [SECURITY.md](../SECURITY.md).
