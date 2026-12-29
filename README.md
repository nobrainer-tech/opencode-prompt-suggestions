# opencode-prompt-suggestions

Your next message, suggested after every turn in [OpenCode](https://opencode.ai) Desktop: what Claude Code calls
prompt suggestions and Codex calls composer predictions.

When the agent finishes a turn, a small pill above the prompt shows the message you are most likely to send next.
Press **Tab** to put it in the prompt, edit it if you like, and send it yourself. Nothing is ever sent for you.

![A suggestion above the prompt, then Tab puts it in](https://raw.githubusercontent.com/nobrainer-tech/opencode-prompt-suggestions/main/docs/demo.gif)

*The animations below show the UI from 0.1 before the port to the OpenCode Desktop Psychoscript API; the look of the pill and the settings page are the same in 0.2.*

Real suggestions from Claude Sonnet 5.5:

| The agent's last reply | Suggestion |
| --- | --- |
| Fixed the crash on empty input; the tests have not run yet. | Run the tests now and tell me if anything fails. |
| Added the /health endpoint, but it is not committed yet. | Commit it with a short message and push it. |
| Two names for an EU VAT number validator: which one do you want? | isValidEuVatNumber |
| 4 | *(nothing: there is no clear next step)* |

Suggestions follow the language of the conversation, and the plugin's interface is in English and Polish.

## Install

Needs OpenCode Desktop 2.6 or newer, which loads GUI plugins with the Psychoscript plugin manifest (contract 1.23).

Add the plugin to your global OpenCode config (`~/.config/opencode/opencode.json` or `opencode.jsonc`), then reopen
OpenCode Desktop:

```jsonc
{
  "plugins": ["opencode-prompt-suggestions"],
}
```

The first time you open the plugin it asks for the `server-write` capability: that is the one short `session.generate`
request per finished turn. The first time a turn could get a suggestion, the pill asks **Suggest my next message?**
Choose **Turn on**. You can change it later in **Settings › Prompt suggestions**, or with **Turn on/off prompt
suggestions** in the command palette.

## Use

| Action | How |
| --- | --- |
| Use the suggestion | **Tab** in the empty prompt, or click the pill |
| Dismiss it | **Esc**, or just start typing |
| Rebind the keys | **Settings › Shortcuts**, section *Prompt* |

When no suggestion shows, Tab and Esc keep doing what they always do.

## What it costs and what it sends

Each finished turn makes **one** short request to the session's own model, with the session's own context, through
OpenCode's `session.generate` (`POST /api/session/{id}/generate`). It adds nothing to the conversation, runs no tools, and goes to the same provider the
session already uses. Providers with prompt caching serve almost all of that context from cache: with Claude Sonnet
5.5 and a 50,000-token session, one suggestion cost about $0.006 (5 to 20 output tokens).

It asks only when a suggestion can be useful:

- the turn ended normally (not cut off, failed or waiting on a tool, permission or question);
- the session is a main session, not a subagent;
- the prompt is empty and in normal mode (not shell mode);
- this OpenCode window has focus.

A turn is asked once, even across windows, reloads and turning the feature off and on: the plugin keeps the ids of
turns it already asked. Once you use, dismiss or type over a suggestion, or the model has no clear next step, that
turn stays quiet. **Settings › Prompt suggestions** counts every request when it is sent, and the tokens and cost of
every reply that arrives, including replies that were never shown. The plugin stores only those counts and turn ids,
never prompt or suggestion text.

*Screenshot from 0.1; 0.2 keeps the same settings page inside the host's settings frame.*

<img src="https://raw.githubusercontent.com/nobrainer-tech/opencode-prompt-suggestions/main/docs/settings.png" alt="Settings page with the switch and usage counts" width="560">

## How it works

`gui/machine.ts` holds the whole suggestion lifecycle as one pure state machine (requesting, ready, settled), in the
style of OpenCode's built-in plugins. `gui/init.tsx` is the window half of the plugin: it feeds the machine events from
the routed session's latest finished turn and the composer, and runs its effects: one request, cancellation, insertion.
The machine guarantees one request per turn, that a late reply never shows after you moved on, and that a draft you
typed is never overwritten.

The plugin is an OpenCode Desktop Psychoscript plugin: `gui/plugin.toml` is its manifest (id `opencode-prompt-suggestions`,
contract `1.23`, capability `server-write`, three small stores: settings, usage, asked turns), the English and Polish
texts live in `gui/locales`, the pill icon in `gui/icons`.

## Develop

```sh
bun install
bun test          # state machine and reply parsing
bun run typecheck # against the contract 1.23 types of @opencode/plugin
```

To try a local checkout, list its absolute path in `plugins`, or launch the desktop app with `--plugin-dir <path-to-gui>`
for one run. Saving a file in `gui/` reloads the plugin when the app runs with `--plugin-hot`.

The reviewed contract types come from the `@opencode/plugin` dev dependency (`gui-experimental/` folder), the same
contract 1.23 types the desktop app ships in `Contents/Resources/plugin-types`.

## Limits

The suggestion shows as a pill above the prompt, not inline ghost text in the prompt itself.

Checked in OpenCode Desktop 2.6.7 on macOS with a `--plugin-dir` isolated profile: the plugin loads (`plugin index`:
contract 1.23, On), the settings page renders, and the switch, reset button and usage rows respond. That isolated
profile has no routed session, so the pill after a finished turn and Tab/Esc were not driven end to end in the release
app; the requests the plugin makes were checked against a real `opencode-cli serve` 2.6.7 (`GET
/api/session/{id}/message?order=desc`, `GET .../permission`, `GET .../form`, `POST .../generate` returning `{text,
tokens, cost}`), and the lifecycle is covered by the state machine tests. The old source-checkout Playwright e2e was
removed with the legacy `.cjs` bundle.

Third-party GUI plugins run in OpenCode Desktop only; the web app and the TUI do not load them. In the terminal,
[opencode-autosuggestions](https://www.npmjs.com/package/opencode-autosuggestions) and
[opencode-ghost](https://www.npmjs.com/package/opencode-ghost) show suggestions inside the TUI prompt.

## License

MIT

## Verification in 0.2.0

What was checked on OpenCode Desktop 2.6.7 (macOS, release binary, isolated profile with `--plugin-dir gui`) and recorded under `verify/desktop/`:

- `load-plugin-index.txt`: `--plugin-index` lists `opencode-prompt-suggestions 0.2.0 (contract 1.23, Dev, On)`, its three commands (`use` [tab], `dismiss` [escape], `toggle`) and both settings search entries. No legacy `.cjs` warning.
- `negative-control-legacy-warning.txt`: the server log lines for the 0.1.1 `.cjs` package: `legacy Electron .cjs GUI bundle is no longer supported; migrate to Psychoscript plugin.toml`.
- `settings-page-transcript.txt` and `settings-page.png`: the settings page rendered inside the host frame; the switch toggles (control fill `#5c5c5cff` ↔ `#3b5cf6ff`) and the reset button dispatches.
- `server-api-transcript.txt`: against a real `opencode-cli serve` 2.6.7, `GET /api/session/{id}/message`, `/permission`, `/form` and `POST /api/session/{id}/generate` (returns `text`, `tokens`, `cost`; adds no message to the session).

Not checked end to end in the release app: the pill after a finished turn and Tab/Esc on it. The isolated profile of the release binary only shows its bundled fixture sessions, with no routed session and no composer (`Sessions.Routed()` is `null`), so the plugin's pill never has a turn to show there; that flow is covered by `machine.test.ts` and `gui/checks.test.ts` only.
