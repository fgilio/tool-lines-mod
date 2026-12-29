# tool-lines

A [Claude Code](https://code.claude.com) mod that draws each tool call as one compact line and hides its result block. Click a line's name to see the full call in a side pane.

Forked from the `tool-lines` mod in [Tickloop/claude-mods](https://github.com/Tickloop/claude-mods) by [Pulkit Arya](https://github.com/Tickloop). The compact line is their work. This fork adds the detail pane and shorter subjects.

```text
● tool_call: Bash(grep -n "x" …/types/claude-code.d.ts)
● tool_call: Read(…/hooks/register.ts)
● tool_call: Edit(~/notes.md) - error
```

## What it does

- **One line per call**: `tool_call: Tool(subject) - meta`. The dot is yellow while the call runs, green when it is done, and red when it fails.
- **Readable subjects**: a command drops its shell setup (`T=/path;`, `cd dir &&`, `set -e;`). A command or a path writes your home folder (`$HOME`) as `~` and keeps the last two segments of a long path. A URL, a search pattern or a prompt stays as written. The subject uses the whole row and is cut by terminal cells, so wide characters and emoji fit.
- **Narrow terminals**: under 126 columns the label drops `tool_call:`, and an MCP tool reads `server:tool`, so `mcp__claude_ai_Nightwatch__list_exceptions` becomes `Nightwatch:list_exceptions`. The subject wraps to at most three rows when it has 40 cells or more beside the name. With less room, the call stays on one row, unless its meta needs more.
- **Detail pane**: click the dot or `tool_call: Tool` to open the call's full input and result in a side pane. Both underline under the pointer. A click on the subject does nothing, so a misclick on the line leaves the pane closed. Bash shows the command, stdout and stderr, and the background task or saved file its output went to. Edit and Write show a diff, or the content, and a staged write reads as held for review. Read shows the numbered file lines. Other tools show their JSON. Terminal colors and progress lines are drawn as the terminal shows them. Click the same dot or name again to close the pane.
- **ctrl+o**: the expanded transcript stays as the engine draws it.

Clicks reach the mod in the fullscreen terminal.

## Diagnostics

Sometimes a row loses its `tool_call:` line and Claude Code draws its own `● Bash(…)` in its place. To find out why, the mod keeps a short log in its store, a JSON file at `~/.claude/plugins/store/tool-lines_<marketplace>-<hash>.json`. Each session writes its own key, `session:<id>`, and the store keeps the newest 30 sessions:

- **`loads`**: when the module loaded. Two loads in one session mean a plugin reload or a restart of the hook worker, which also clears the mod's memory.
- **`events`**: the newest 200, each with its time:
  - a switch between the compact view and the expanded one (ctrl+o): the row that reported it and, on the way back, how long the expanded view lasted and how many tool rows it left to Claude Code
  - a hook that failed: which one, whether it threw or ran out of time, its message, and the tool call it drew
- **`version`**: the Claude Code version.

A module logs at most 20 events in 10 seconds. Past that it counts the events it drops, and the next event it logs carries the count as `suppressedBefore`, so a loop can't push older events out of the log.

Print the log from this repository:

```sh
bun run diagnostics                  # everything, oldest first
bun run diagnostics --since 2h       # an age (30m, 2h, 3d) or an ISO time
bun run diagnostics --session 496db952 --json
```

A switch to the expanded view that lasts under 1.5 seconds and leaves rows to Claude Code is not a ctrl+o anyone pressed, so the report marks it `<< LIKELY GLITCH`. The session id names the transcript, `~/.claude/projects/*/<session>.jsonl`, to see what the session was doing at that time. The log writes nothing for the common path: only these rare events, after the hook returns.

## Requirements

- Claude Code 2.1.302 or newer. CI runs the mod's tests on 2.1.302.
- The fullscreen terminal, for the clicks that open the detail pane.

## Install

```text
/plugin marketplace add fgilio/claude-plugins
/plugin install tool-lines@fgilio
```

Then run `/reload-plugins`.

## Development

You need [Bun](https://bun.sh) and Claude Code.

```sh
bun install              # the pinned tools, and the pre-commit hook
bun run check            # format, lint, type check, Markdown and the Bun tests
bun run typecheck:mod    # the strict type check, against Claude Code's types
claude plugin test .     # the mod's tests, inside Claude Code
claude plugin validate .
claude --plugin-dir .    # a session with the mod loaded
```

The repository follows the fleet standard in [fgilio/claude-plugins](https://github.com/fgilio/claude-plugins/blob/main/fleet/README.md), with the code profile. A few parts are particular to a mod:

- **Tests**: the tests in `tests/` import `claude-code/testing`, so only `claude plugin test .` runs them, and CI does so in its `mod-tests` job. `bun run test` is `bun test ./scripts`: the Bun tests of the scripts, named `*.spec.ts` because `claude plugin test` loads every `*.test.ts` as a mod test.
- **Types**: the plugin API's declarations come from the Claude Code binary and are never committed. `bun run typecheck:mod` runs `scripts/claude-code-types.ts`, which writes them to the gitignored `.claude-plugin/types/claude-code.d.ts`, then checks the mod with `tsconfig.mod.json`, which has no Node or Bun globals, as in Claude Code. The script runs the binary with no credentials, so it makes no model call. It uses `--claude <path>`, else `$CLAUDE_CODE_BIN`, else the `claude` on your PATH. CI runs it in `mod-tests` on the pinned release.
- **Without Claude Code**: `bun run typecheck` (the fleet's pass, in `bun run check`) types the mod against `shim/claude-code.d.ts`, a copy of the Claude Code API shapes the mod and its tests use, narrowed to the members they touch, with no `any`. It catches mistakes in the mod's own code and most misuse of the API. Only `typecheck:mod` checks the mod against the declarations of a real Claude Code release.
- **A new Claude Code release**: set `CLAUDE_CODE_VERSION` and `CLAUDE_CODE_SHA256` in `.github/workflows/ci.yml` together. `typecheck:mod` fails in CI when the binary's version differs from `CLAUDE_CODE_VERSION`.

## Credits

- Original mod: `tool-lines` in [Tickloop/claude-mods](https://github.com/Tickloop/claude-mods), forked at commit [`1042852`](https://github.com/Tickloop/claude-mods/commit/1042852b769b36124ac8718df19710d8027ea1e4).

## License

The MIT license in [LICENSE](LICENSE) covers only this fork's own changes. The code inherited from the `tool-lines` mod in [Tickloop/claude-mods](https://github.com/Tickloop/claude-mods) carries no license grant from its author, so anyone who redistributes it needs that author's permission. If you are that author and want the terms of your part changed or the fork taken down, open an issue.
