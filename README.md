# claude-code-mods

Mods for Claude Code, as one plugin marketplace (`ohad-mods`).

| Mod | What it does |
| --- | --- |
| `token-meter` | A band above the prompt with the subscription limits and the weekly pace, and a pane with token use per hour, day and week, split by model (`/tokens`, `/tokens-budget`) |
| `session-lights` | Windows only. An always-on-top window outside Claude with one light per session: red when it waits for you, amber while it works, green when it is done. A session that has been done for more than 20 minutes folds away into a footer line that counts it; click the line to show or hide those sessions. Click a row to open that session in the desktop app. `/lights` opens the window or brings it back |

## Install

```
/plugin marketplace add ohadkle/claude-code-mods
/plugin install token-meter@ohad-mods
/plugin install session-lights@ohad-mods
```

`token-meter` needs Python 3 on the `PATH` (`python` or `py -3`). `session-lights` needs Windows and PowerShell.

## Update

```
claude plugin marketplace update ohad-mods
claude plugin update token-meter@ohad-mods
claude plugin update session-lights@ohad-mods
```

Restart the session afterwards. The session-lights window outlives sessions: right-click it, choose Exit, and run `/lights` to start the new version.

## Tests

```
cd mods/token-meter && python -m pytest tests -q
```

The `session-lights` tests are TypeScript and run with the test runner you use for Claude Code mods.

## License

MIT, see `LICENSE`.
