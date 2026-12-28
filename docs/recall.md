# Recall

Hooks inject one-line abstracts under a token budget at session start, on every user prompt, before tool calls and after a failed Bash command. The agent reads a memory's full body with `memory_get` and the full id on the recalled line.

## What the agent sees

The injection holds abstracts only, never content. Tokens are estimated as characters / 4, and an injection never exceeds 9,500 characters whatever the budget, because the host truncates additional context above 10,000:

```
Native auto memory is also on: store durable lessons with memory_store, not in the auto-memory MEMORY.md.
memory degraded (model missing) — run /memory-doctor
<memory>
Recalled memory from earlier sessions; verify it against the current code. Apply or follow each line, or say why it does not apply, then send memory_feedback for every id.
Constraints:
- Apply — release only from the main branch (valid from 2026-10-13 · project · 01K7Q3M5X8R2C9V4N6B1T0ZJHD)
Preferences:
- prefer pnpm for new TypeScript projects (valid from 2026-10-02 · user · 01K6ZP2Y7W3N8D5Q1F4H9GX0RB)
Project facts:
- deploys go to the ECS cluster (valid from 2026-10-10 · project · 01K7JD9C4T6M1Q8W2Z5R3N7BXA)
Procedures:
- Follow — run uv run pytest -q from the repository root (valid from 2026-10-11 · project · 01K7MA0F3H8B6Y2K9V1D4S7CWE)
</memory>
```

The first line appears only on Claude Code, at session start while native auto memory is on. The second appears only when a prompt's recall ran degraded. Empty sections are left out. Constraints start with `Apply —`, procedures with `Follow —`.

## When recall runs

| Event | Behaviour | Budget |
|---|---|---|
| `SessionStart` | the active constraints and preferences of the user and the project, ranked by derived importance, then rows injected fewer than 500 injection events ago, then recency; on a branch carrying a ticket id then up to 3 rows keyed with it (see below); on `resume` and `compact` also every row injected earlier in the session | `recall_budget_tokens` (1200) |
| `UserPromptSubmit` | admission, then KNN over each memory's vector and its recall questions plus FTS5 candidates, then the prompt gate (see [Prompt recall](#prompt-recall)); at most 3 rows, best score first | `recall_budget_tokens` (1200) |
| `PreToolUse` (`Bash\|Edit\|Write\|Read`) | no embedding: the Bash command head (`pytest`, `git commit`, `uv run pytest` → also `pytest`), the heads of a command run through `bash -c`, `sh -c`, `zsh -c`, `docker exec`, `docker compose exec` or `docker-compose exec`, options before `-c` or `exec` included (`docker exec -it django bash -c "pytest -x"` → `docker exec django`, `pytest`) and the project paths its arguments name with their directory prefixes (`go test ./internal/it/...` → `internal/it/`), or the tool name as the host calls it and the read or edited path (`Edit` on Claude Code, `edit` on OpenCode, `apply_patch` on Codex, relative path, basename, directory prefixes, extensions) matched exactly against each memory's anchors, closest match first | `pretool_budget_tokens` (300) |
| `PostToolUseFailure` (`Bash`) | no embedding: terms of the redacted error text and the failed command, matched exactly against each memory's anchors, closest match first, once per session and command (see below) | `pretool_budget_tokens` (300) |

Before a tool call and after a failed command, the line with the closest anchor match comes first, so it is the one that survives when the budget cuts the list:

- For a file: the project-relative path, then the basename, the directory prefixes (deeper first), the extensions (longer first) and last the tool name.
- For a Bash command: the paths its arguments name, then the command heads, longer before shorter (`git push origin` before `git push`).
- After a failed command: the terms of the error text, then the command, longer before shorter.

An anchor that is [muted](#muted-triggers) for a memory no longer recalls it at that moment.

Recall on a prompt, before a tool call and after a failed command follows the repository being worked in, not the directory the session was opened in. For Read, Edit and Write that is the git repository holding the file; for a prompt and for Bash it is the git repository of the working directory the host reports. Its memories are recalled and its paths are matched relative to its root, so a session opened in a folder above several repositories recalls each one's memories while it works there. Outside any git repository, and when the session itself was opened inside that repository, the session's project is used. `SessionStart` always uses the session's project.

Prompts and tool calls skip a line already shown since the latest session start, with one exception: a line that the start itself showed comes back once, at the first prompt, tool call or failed command it matches. A failed command can also show a line again under its [own rule](#recall-on-a-failed-bash-command). Every new start (`startup`, `resume`, `clear` or `compact`) begins the count again. On OpenCode the first message is both the start and the first prompt, and a line shows only once in it.

Dedup scope, observed 2026-10-20: subagent hooks carry the parent's `session_id`, so a row injected in the parent is skipped inside a subagent. A line from the session start is the exception. The session and its subagents share its one repeat, so when a subagent matches it first, the parent does not get it again.

## Prompt recall

Admission comes first: slash commands and prompts with fewer than 3 distinct words of two or more letters inject nothing and never load the model. No word list decides what counts, and text in scripts written without spaces, such as Japanese or Chinese, is split into words first.

A memory's cosine is the better of its own vector's and its best recall question's. One gate serves every language: a calibrated linear score must reach the frozen threshold. The score combines the cosine, its gap to the best candidate, its gap to the mean of the prompt's 10 nearest memories (a sparse store fills the missing ones with a calibrated background cosine), the BM25 strength, whether the memory is the best candidate, and whether its key or keywords match the prompt. Beliefs and unverified rows also need a key hit.

The gate is fitted, not hand-tuned: `npm run eval:fit` stores the eval corpus through the real memory server, collects every calibration prompt's candidates the way the hook does (240 positive and 207 negative prompts in English and Czech), fits a logistic model on them and picks the threshold with the most gold hits whose false-injection rate stays within 3%; the weights, threshold and background cosine live in `src/calibration.ts`, and a test pins the record to the live embedding model and its query, passage and question inputs. What the fitted gate reaches on the held-out split and on prompts in German, Spanish, Polish and Japanese is in [Evaluation](evaluation.md#prompt-recall).

An embedding run has a 1.5 s deadline per event (`ACM_EMBED_DEADLINE_MS`). Without a query vector, `UserPromptSubmit` injects only the degraded warning, which names `embedding timeout` when the deadline passed and `model missing` when the model failed.

## Events per host

The table above names Claude Code's events. Codex and OpenCode run the same recall from their own events:

| Recall | Claude Code | Codex | OpenCode |
|---|---|---|---|
| session start | `SessionStart` | `SessionStart` | the first `chat.message` of a session. At a compaction, `experimental.session.compacting` adds the recall to the text the summary is written from. The agent does not get those lines itself; they come back at their next match |
| every prompt | `UserPromptSubmit` | `UserPromptSubmit` | `chat.message` |
| before a tool call | `PreToolUse` | `PreToolUse` | none: recall for the tool is appended after the call, from `tool.execute.after` |
| after a failed Bash command | `PostToolUseFailure` | none | `tool.execute.after` of `bash`, failure read from `metadata.exit` |
| Stop checkpoint | `Stop` | `Stop`, answered as `{"decision":"block","reason":…}` whose reason becomes the continuation prompt | `session.idle`, answered by a re-prompt through the plugin's client |

Codex gives its hooks no exit status for a Bash command, so Codex has no failure capture and no failure recall, and `resolution` signals stay inert. On OpenCode the injected text is added as a text part of the message. The recall header names the bare `memory_feedback`, the server's own tool name; each host prefixes it as listed in [MCP tools and skills](tools.md).

Texts that tell you to run the doctor name the host's form: `/memory-doctor` on Claude Code, and on Codex and OpenCode the `node <root>/dist/cli.js doctor` line from [Commands and CLI](cli.md).

## Turning recall off

`recall off` turns recall off for the current project (its git repository, or its directory outside git). The hooks inject no memories there, while capture, the Stop checkpoint, `memory_store` and `memory_search` keep working. `recall on` turns it back on. On Claude Code run `/memory-recall off` or `/memory-recall on`; on Codex and OpenCode run the `recall on|off` line from [Commands and CLI](cli.md) inside the project.

## Branch-aware session start

Session start reads the current branch inside the `git rev-parse` call that already resolves the project (`--git-common-dir --git-dir`, then the `HEAD` file of the git dir), so no git process is added. The ticket id is the first token of 2–10 letters or digits, a hyphen and 1–6 digits in the branch name, upper-cased: `fix/TOUCH-4945/guide-list-search` and `fix/touch-4945-x` both give `TOUCH-4945`. Words of the branch name are never used. When there is a ticket, up to 3 memories of the project and the user are added after the pinned constraints and preferences and before the rows carried over on `resume` and `compact`, the most important first, within the same budget and the same SessionStart recall event. A memory matches only when one of its anchors equals the ticket id or its keywords hold it as a phrase (`TOUCH-4945` or `touch 4945`); `touch` alone or `TOUCH-49450` never match, and another project's memories never do. A version-like name such as `release-2026` reads as the ticket `RELEASE-2026` and matches only memories keyed with exactly that id. On `main`, a detached HEAD, outside git or when git fails, session start is unchanged. A repository on the reftable ref format keeps no branch in its `HEAD` file, so it gets no ticket rows. In a repository whose path holds a newline the two-line answer is ambiguous, so one more `git rev-parse --git-common-dir` resolves the project to the same id, and it gets no ticket rows. To make a lesson come back on its ticket's branch, put the ticket id, upper-case as it appears in the branch, into both `keywords` and `anchors`.

## Recall on a failed Bash command

When a Bash command fails (`PostToolUseFailure`, not an interrupt), a visible memory is injected only when one of its anchors equals a term or the command; its conflict key and keywords are not matched on this path.

Terms come from the error text Claude Code passes, redacted first and cut to its first 500 characters, at most 32 of them: error class names (`TypeError`, `ModuleNotFoundError`), upper-case codes (`ENOENT`, `SQLITE_BUSY`, `ECONNREFUSED`, `E401`), the module name after `Cannot find module`, `No module named` or `could not resolve`, and path basenames (`tax.py`). The `Exit code N` line, `:line:col` suffixes, hex runs of 7 or more, durations, timestamps, absolute path prefixes, colour codes, the redaction marker and status words such as `ERROR`, `ERR`, `FAIL` or `PASS` never become terms.

The command is the last one of the call, leaving out `cd` and similar and whatever its output is piped into: in `cd web && npm test | tail` it is `npm test`. In a loop or an `if` it is the command inside, heredoc bodies are skipped, and wrappers such as `sudo` or `npx` are dropped. A one-word command matches an anchor equal to that word: `pytest -q` matches `pytest`. A longer command matches by its first two or three words, cut at the first flag: `git push origin main` matches `git push` and `git push origin`, and `uv run pytest -q` matches `uv run` and `uv run pytest`. The first word of a longer command alone never recalls it. Unlike recall before a tool call, this does not look inside `bash -c` or `docker exec`.

A failed command shows a line even when a session start, a prompt or an earlier tool call already showed it, but not when the recall before that same call did. With parallel tool calls on Claude Code there is one exception: when a newer call of the session has started in between, the line can show again. Failure recall runs once per session and command: the first failure that injects something uses that command up for the rest of the session, even after it passes, so a later failure of it stays silent even when its error names another memory. A failure that injects nothing leaves the command unused. Failures show one memory at most once until the next session start.

It shares the PreToolUse budget (`pretool_budget_tokens`), does nothing while recall is off and loads no model. The error text is never stored; only the command head is, for the resolution moment. To make a lesson come back on its error, put the code, class name or module name into `anchors`. To make it come back when a command fails, anchor it on that command.

## Muted triggers

A trigger is one anchor of one memory at one moment, either before a tool call or after a failed command. Recall mutes a trigger whose line keeps showing and is almost never used: it was judged in at least 10 sessions and marked `used` in at most 10% of them. A session counts once, and only by a `memory_feedback` verdict given after the line showed. The check runs when a `not_applicable` or `wrong` verdict arrives.

A muted trigger stops only that anchor at that moment. The memory's other anchors still work, the same anchor still works at the other moment, and recall at session start and on a prompt is not affected. Constraints and preferences can be muted too.

All muted triggers of a memory come back when:

- the memory gets a `used` verdict, for example after `memory_search` found it. The earlier verdicts stay counted, so the next useless showing mutes a trigger again if `used` sessions are still at most 10% of its judged sessions.
- its title, abstract, content or anchors are edited, with `memory_update` or a `memory_store` resolved as `UPDATE`. Counting then starts from zero. Editing only `questions` or `keywords` changes nothing.

`memory_status` lists them under `muted_triggers`: how many there are for this project and user scope, and the newest 10 with the memory's id and title, the moment, the anchor, the judged and used sessions and the time it was muted. Superseded memories are left out.
