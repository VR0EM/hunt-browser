# Contributing

Issues and pull requests are welcome. For something large, open an issue first so we can agree on the approach.

```sh
npm ci --ignore-scripts
npm run test:unit   # fast, no browser
npm test            # opens real Brave windows with a fake app and a temporary profile
npm run lint        # npm run format fixes the formatting
```

- Tests never touch your own `~/.hunt-browser`.
- Changes must work on macOS, Linux and Windows; GitHub Actions tests all three.
- Changes to the account check, the pause, the scope or the gate need a test that fails without the change.
- **Never put real targets, accounts, tokens or addresses in code, tests, issues or screenshots.** Use `example.com` and the fake app in
  `test/fixture.mjs`.

## The website and the videos

The website is the folder `site/`: plain HTML, CSS and JavaScript, no build step. The videos are recordings of the real tool with the
fake app. After a visible change, start the workflow **record demo**, download its result, and copy `media/` to `site/media/` and
`media/demo.gif` to `docs/`. `demo/record.mjs` is the script.
