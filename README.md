# Adaptive cognitive memory

![A correction typed in a Claude Code session is stored with memory_store, and a new Codex session in the same project recalls it as a constraint](docs/images/banner.gif)

[![CI status](https://github.com/d2a8k3u/adaptive-cognitive-memory/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/d2a8k3u/adaptive-cognitive-memory/actions/workflows/ci.yml)
[![latest release](https://img.shields.io/github/v/release/d2a8k3u/adaptive-cognitive-memory)](https://github.com/d2a8k3u/adaptive-cognitive-memory/releases/latest)
[![license](https://img.shields.io/github/license/d2a8k3u/adaptive-cognitive-memory)](LICENSE)
[![Node.js 22 or newer](https://img.shields.io/badge/node-%E2%89%A522-blue)](docs/install.md#requirements)

Gives Claude Code, Codex and OpenCode one local memory shared by every project: what the agent stores in one session comes back in later sessions, on any of the three hosts. It is built for developers who switch between these agents, write prompts in more than one language, or do not want a second model or service reading their sessions. Recall runs on a local multilingual embedding model inside the hooks, with no extra model calls, and [its accuracy is measured](#measured).

## Install

You need Node.js ≥ 22. On Claude Code, run:

```bash
claude plugin marketplace add d2a8k3u/claude-marketplace
claude plugin install adaptive-cognitive-memory@d2a8k3u-construct
```

Codex and OpenCode need a few more steps (dependencies, the MCP server entry, and on Codex the hook review): follow [Install](docs/install.md#install).

The first session downloads the embedding model (about 120 MB) in the background. Then check the install with `/memory-doctor` on Claude Code, or with the doctor line from [Commands and CLI](docs/cli.md) on Codex and OpenCode. It rates every check `ok`, `warn` or `fail` and gives the fix for each one that is not ok.

On Claude Code, uninstalling the plugin from the last scope it is installed at deletes the store until you move it. Export or move the store first: [Uninstall](docs/install.md#uninstall).

## How it works

Every project, on every host, reads and writes one `memory.sqlite` in the shared data directory, `$HOME/.local/share/adaptive-cognitive-memory` by default ([Storage](docs/storage.md#layout)). An existing Claude Code store stays where it is until you move it with one command ([Move the Claude Code store](docs/storage.md#move-the-claude-code-store)).

A memory has a scope, `project` (visible only in that project) or `user` (visible everywhere), and a type: `semantic` (facts), `procedural` (how-tos), `episodic` (session events) or `pattern` (lessons and preferences). Memories are stored in English. Each one carries recall questions in English and in the user's language, and the local embedding model is multilingual, so prompts in other languages find them.

Recall is automatic. Hooks inject one-line abstracts under a token budget at session start, on every prompt, before tool calls and after a failed Bash command. The agent reads a memory's full body with `memory_get`.

![Hook output for four demo memories: session start injects a constraint and a preference, a Czech prompt recalls an English deploy fact, a pytest command recalls the test procedure, and the same question in another project injects nothing](docs/images/recall-output.png)

Capture is explicit: nothing is saved automatically. The agent stores durable knowledge with the `memory_*` MCP tools, guided by the bundled `memory` skill. It notices a correction or a remember request itself, in any language; the hooks only point at a failing command that later passed. A store that finds related memories writes nothing and returns them, and the agent decides to supersede, update, skip or add. Superseded memories stay readable but never reach recall.

No outbound request carries memory content: the MCP server talks stdio only and the hooks make no LLM calls. The one network operation is the one-time model download from Hugging Face (`huggingface.co`). Recalled memories do reach your agent's model provider, as part of the conversation. Secrets are redacted when a memory is stored and again on export.

A broken part is never silent. Without the embedding model or the sqlite-vec extension, recall falls back to FTS5 keyword search with a visible warning. A native module that does not load, or a database written by a newer plugin version, turns memory off with one notice at session start. The doctor names the broken piece and its fix.

## Measured

On labelled prompts the gate was never fitted on, prompt recall injects the right memory for 57.5% of the prompts that have one, 82% of the lines it injects are right, and it injects something on 2 of 120 prompts that have none. Before a tool call it finds the right memory in 84% of cases and injects nothing on any of 57 cases without one. A prompt hook takes about 620 ms at p95 against 1,000 memories on an Apple M4 Pro, most of it loading the embedding model. [Evaluation](docs/evaluation.md) has the method, every suite and the commands to rerun them.

![Hit rate, share of right lines and injections on negative cases for prompt, pre-tool and failed-command recall](docs/images/recall-quality.png)

The chart shows the run of 2026-11-25; recall after a failed command has changed since, and [Evaluation](docs/evaluation.md#tool-recall) has the current numbers.

## Compared with claude-mem and Claude Code auto memory

| | adaptive-cognitive-memory | claude-mem | Claude Code auto memory |
|---|---|---|---|
| What is stored | lessons the agent decides to keep: corrections, conventions, procedures, facts | observations an observer model writes from the session's tool activity | notes Claude writes into Markdown files |
| Extra model calls | none | the observer model: Claude, Codex, Gemini, OpenRouter or an OpenAI-compatible API | none |
| Loaded at session start | one-line abstracts, at most 1,200 tokens by default | 50 observations by default (`CLAUDE_MEM_CONTEXT_OBSERVATIONS`) | the first 200 lines or 25 KB of `MEMORY.md` |
| Recall on each prompt | by meaning, under a token budget | off by default (`CLAUDE_MEM_SEMANTIC_INJECT`) | no; Claude reads other memory files on demand |
| Scope | `project` memories in their project, `user` memories in every project | the current project; `CLAUDE_MEM_CONTEXT_PROJECTS=all` reads every project | the current repository |
| A fact that changed | the store returns the related memories and the agent supersedes, updates or skips | duplicates are merged by normalized title | Claude edits the file |
| Prompts in other languages | a multilingual embedding model and recall questions in English and your language | its search "works best for languages that separate words with spaces" | Claude reads the files itself |
| Published recall measurement | [Evaluation](docs/evaluation.md) | none in its docs | none in its docs |
| Storage | one SQLite file with sqlite-vec | SQLite and Chroma in a background worker | Markdown files in `~/.claude/projects/<project>/memory/` |

Checked on 2026-11-28 against the [claude-mem README](https://github.com/thedotmack/claude-mem), its [configuration docs](https://docs.claude-mem.ai/configuration) and Claude Code's [memory docs](https://code.claude.com/docs/en/memory).

## Host differences

Codex has no failure capture, no recall after a failed command and no statusline badge. OpenCode appends pre-tool recall after the tool call and has no statusline badge. Both run the commands as CLI lines instead of slash commands. The full matrix is in [Install](docs/install.md).

## Documentation

### Using the plugin

- [Install and uninstall](docs/install.md): per-host install, the capability matrix, the embedding model download, keeping your memories when you uninstall
- [Recall](docs/recall.md): what the agent sees, when each hook recalls and on which host event, turning recall off, branch-aware session start, recall after a failed Bash command
- [Evaluation](docs/evaluation.md): how recall is measured, the current results and how to rerun them
- [Capture](docs/capture.md): the two-phase store, capture moments, the Stop checkpoint and what the hooks print
- [MCP tools and skills](docs/tools.md): every `memory_*` tool with its arguments and result, and the `memory-curate` and `memory-anchor` skills
- [Commands and CLI](docs/cli.md): the per-host `doctor`, `recall on|off` and `statusline` lines, `store move`, export, import, re-embedding and the doctor checks
- [Statusline badge](docs/statusline.md): the opt-in Claude Code badge and the line for your statusline script
- [Configuration](docs/configuration.md): plugin options, `ACM_DATA_DIR`, `ACM_HOST`, environment variables and Claude Code's native auto memory
- [Changelog](CHANGELOG.md): what changed in each release
- [Security policy](SECURITY.md): how to report a vulnerability privately

### Developing the plugin

- [Development](docs/development.md): where everything lives, checks, the test suite, performance gates, the Codex hook schema fixtures, the live smoke procedure and the real-session eval
- [Storage](docs/storage.md): the database tables, project ids, concurrency, schema versions, the shared directory layout and the store move
- [Contributing](CONTRIBUTING.md)
