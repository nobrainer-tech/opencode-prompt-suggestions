# opencode-prompt-suggestions

Your next message, suggested after every turn in [OpenCode](https://opencode.ai) Desktop: what Claude Code calls
prompt suggestions and Codex calls composer predictions.

When the agent finishes a turn, a small pill above the prompt shows the message you are most likely to send next.
Press **Tab** to put it in the prompt, edit it if you like, and send it yourself. Nothing is ever sent for you.

![A suggestion above the prompt, then Tab puts it in](https://raw.githubusercontent.com/nobrainer-tech/opencode-prompt-suggestions/main/docs/demo.gif)

Real suggestions from Claude Sonnet 5.5:

| The agent's last reply | Suggestion |
| --- | --- |
| Fixed the crash on empty input; the tests have not run yet. | Run the tests now and tell me if anything fails. |
| Added the /health endpoint, but it is not committed yet. | Commit it with a short message and push it. |
| Two names for an EU VAT number validator: which one do you want? | isValidEuVatNumber |
| 4 | *(nothing: there is no clear next step)* |

Suggestions follow the language of the conversation, and the plugin's interface is in English and Polish.

## Install

Add the plugin to your global OpenCode config (`~/.config/opencode/opencode.json` or `opencode.jsonc`), then reopen
OpenCode Desktop:

```jsonc
{
  "plugins": ["opencode-prompt-suggestions"],
}
```

The first time a turn could get a suggestion, the pill asks **Suggest my next message?** Choose **Turn on**. You can
change it later in **Settings › Prompt suggestions**, or with **Turn on/off prompt suggestions** in the command
palette.

## Use

| Action | How |
| --- | --- |
| Use the suggestion | **Tab** in the empty prompt, or click the pill |
| Dismiss it | **Esc**, or just start typing |
| Rebind the keys | **Settings › Shortcuts**, section *Prompt* |

When no suggestion shows, Tab and Esc keep doing what they always do.

## What it costs and what it sends

Each finished turn makes **one** short request to the session's own model, with the session's own context, through
OpenCode's `session.generate`. It adds nothing to the conversation, runs no tools, and goes to the same provider the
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

<img src="https://raw.githubusercontent.com/nobrainer-tech/opencode-prompt-suggestions/main/docs/settings.png" alt="Settings page with the switch and usage counts" width="560">

## How it works

`src/machine.ts` holds the whole suggestion lifecycle as one pure state machine (requesting, ready, settled), in the
style of OpenCode's built-in plugins. The renderer in `src/gui.tsx` feeds it events from the session data and runs
its effects: one request, cancellation, insertion. The machine guarantees one request per turn, that a late reply
never shows after you moved on, and that a draft you typed is never overwritten.

## Develop

```sh
bun install
bun test          # state machine and reply parsing
bun run typecheck
bun run build     # dist/gui-experimental.cjs
```

`bun run e2e` drives a real OpenCode Desktop window: it starts the desktop app from an OpenCode source checkout
(`OPENCODE_SOURCE=/path/to/opencode`, with `bun install` done) in an isolated test profile, with a deterministic
local model, and checks the whole flow: the in-place offer, one request per turn, Tab, Esc, typing over, shell mode, turning the
feature off and on, a turn with no next step, Tab keeping its usual job, a clean conversation history and the usage
counts. Release builds of the
desktop app do not allow remote control, so the test needs the source checkout.

To try a local build, list the checkout's absolute path in `plugins`. OpenCode reloads the GUI when the bundle
changes, so `bun run dev` rebuilds on save.

## Limits

OpenCode's plugin API does not yet let a plugin draw text inside the prompt itself, so the suggestion shows as a pill
above it rather than as inline ghost text. The upstream proposal is
[anomalyco/opencode#56692](https://github.com/anomalyco/opencode/issues/56692).

Checked in OpenCode Desktop 2.4.4 on macOS and on Windows 11, installed from npm. Third-party GUI plugins run in
OpenCode Desktop only; the web app and the TUI do not load them. In the terminal,
[opencode-autosuggestions](https://www.npmjs.com/package/opencode-autosuggestions) and
[opencode-ghost](https://www.npmjs.com/package/opencode-ghost) show suggestions inside the TUI prompt. The TUI side of
the same SDK request is [anomalyco/opencode#65338](https://github.com/anomalyco/opencode/issues/65338).

## License

MIT
