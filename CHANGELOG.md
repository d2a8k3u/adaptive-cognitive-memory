# Changelog

## 2.0.0 (2026-12-28)

- Breaking: `memory_store` refuses a new memory without `questions`, or without `abstract` when the first sentence of `content` is longer than 200 characters. The error names what to add, so repeat the same call with it. Import and existing memories are unchanged.
- The checkpoint after a failed command that later passed asks for what was expected, what happened, why and the correct call for next time, with that command in `anchors` and with recall questions.
- A failed or passed command is named by the last real command of the call: `for f in a b; do npm test; done` was `done` and is now `npm test`.
- A line shown at session start comes back once, at the first prompt, tool call or failed command it matches.
- A failed Bash command shows the memory anchored on that command, also one already shown earlier in the session, once per session and command: after a failed `git push origin main`, a memory anchored on `git push` comes back.
- Breaking: the store moves to schema 10. Update every host that shares it at the same time and [take a copy of the store first](docs/storage.md#update-every-host-together), because an older plugin version refuses an updated store.
- Before a tool call and after a failed command, the closest anchor match comes first, so it is the line kept when the budget cuts the list.
- An anchor that keeps bringing a line nobody uses is [muted](docs/recall.md#muted-triggers) for that memory, before a tool call or after a failed command, constraints and preferences included. A `used` verdict or an edit of the memory brings it back, and `memory_status` lists what is muted.
- `memory_store` and `memory_update` refuse an anchor that matches more than 5 of 100 recent tool calls.
- Redacting secrets takes time in proportion to the text again: 32,000 characters without a space or a slash took about half a second per pass.
- Hooks wait up to 4 seconds for `git` instead of 2, so a slow first `git` call no longer drops the recall or the failed command.
- The `memory-curate` skill also rewrites abstracts that were cut mid-sentence, and the `memory-anchor` skill also narrows anchors that fire too often. Both change a memory only after you approve it.
- `memory_status` leaves superseded memories out of `muted_triggers`, so every trigger it lists belongs to a memory you can still edit.
- `npm run replay` takes `REPLAY_REPAIRS`, a file of edits to stored memories, and shows [what they would have changed in your past sessions](docs/evaluation.md#preview-a-repair) before you make them.

## 1.2.0 (2026-12-03)

- `memory_list` takes `anchored`: `false` lists only memories without anchors, so the procedures and constraints that never come back before a tool call can be found.
- `memory_status` reports `unanchored`: the active procedures and constraints without anchors, for user scope and the project.
- The `memory-anchor` skill proposes anchors for those procedures and constraints in batches of at most 10 and updates each batch only after you approve it. On OpenCode, symlink `skills/memory-anchor` as [Install](docs/install.md#opencode) shows.

## 1.1.0 (2026-12-03)

- Recall on a prompt, before a tool call and after a failed command follows the repository being worked in: a session opened in a folder above several repositories recalls each repository's memories when it edits a file there or works from inside it.
- `memory_store`, `memory_search`, `memory_list`, `memory_update`, `memory_delete` and `memory_relate` take `project_dir`, a directory inside a git repository, so a lesson about another repository than the session's is stored and changed in that repository's project.
- `memory_get` and `memory_feedback` accept the full id of any project's memory, so a memory recalled from the repository being worked in can be read and judged. Changing it from another session needs its `project_dir`.
- A command run through `bash -c`, `sh -c`, `zsh -c`, `docker exec`, `docker compose exec` or `docker-compose exec` recalls memories anchored on its inner command head, options before `-c` or `exec` included (`bash -o pipefail -c`, `docker compose -f test.yml exec`), and the container head (`docker exec django`) matches even with options before the container name.
- Read, Edit and Write also match an anchor equal to the tool name as the host calls it: `Edit` on Claude Code, `edit` on OpenCode, `apply_patch` on Codex.
- Storing a procedure or constraint without anchors returns a `warning`, because it never comes back before a tool call.

## 1.0.0 (2026-11-29)

- Breaking: this repository is no longer a plugin marketplace. Claude Code and Codex install from `d2a8k3u-construct` in [claude-marketplace](https://github.com/d2a8k3u/claude-marketplace). If you installed from the repository marketplace, [move your install](#move-from-the-repository-marketplace): Claude Code stops loading it after the next refresh of that marketplace, and Codex keeps the version you have but cannot upgrade it. Installs from `construct` or `d2a8k3u-construct` and OpenCode clones need no change.
- `memory_feedback` takes up to 100 ids per call instead of 20, so a turn that recalls many memories fits in one call.
- The plugin description no longer says that memory content never leaves your machine. The plugin itself sends none, but recalled memories reach your agent's model provider as part of the conversation.

### Move from the repository marketplace

On Claude Code, if your sessions show the store move notice, [move the store](docs/storage.md#move-the-claude-code-store) first: the new install has its own data directory and does not find a store left in the old one. Keep `--keep-data`, because uninstalling without it deletes a store you have not moved. Quit your sessions, then run:

```bash
claude plugin uninstall adaptive-cognitive-memory@adaptive-cognitive-memory --keep-data
claude plugin marketplace remove adaptive-cognitive-memory
claude plugin marketplace add d2a8k3u/claude-marketplace
claude plugin install adaptive-cognitive-memory@d2a8k3u-construct
```

Set your plugin options again, because Claude Code keeps them per install id.

If you already added that marketplace when it was called `construct`, do not add it again: run `claude plugin marketplace update construct` instead of the `add` line and install `adaptive-cognitive-memory@construct`.

On Codex, run:

```bash
codex plugin remove adaptive-cognitive-memory@adaptive-cognitive-memory
codex plugin marketplace remove adaptive-cognitive-memory
codex plugin marketplace add d2a8k3u/claude-marketplace
codex plugin add adaptive-cognitive-memory@d2a8k3u-construct
```

The plugin cache directory changes, so repeat steps 2 to 4 of the [Codex install](docs/install.md#codex). Your memories stay in the shared directory.

## 0.4.1 (2026-11-25)

- Claude Code installs from the [construct](https://github.com/d2a8k3u/construct) marketplace: `claude plugin marketplace add d2a8k3u/construct`, then `claude plugin install adaptive-cognitive-memory@construct`. Installs from the repository marketplace keep working.
- When the npm dependencies are missing, the session notice names the install id of your copy in its `claude plugin update` command. A checkout loaded in place gets only the `npm ci --ignore-scripts` step.
- [Evaluation](docs/evaluation.md) describes how recall is measured, the current results and the commands to rerun them.

## 0.4.0 (2026-10-30)

- The plugin runs in OpenAI Codex CLI and OpenCode next to Claude Code. All three share one store in `~/.local/share/adaptive-cognitive-memory` (or `ACM_DATA_DIR`), so what one host stores the others recall. [Install](docs/install.md#install) has the steps per host.
- An existing Claude Code store stays where it is until you run `store move` ([Move the Claude Code store](docs/storage.md#move-the-claude-code-store)). The doctor warns until then.
- Codex records no command failures, because it does not report a failing command's exit status to its hooks. OpenCode recalls for a tool call after the call, not before it.

## 0.3.0 (2026-10-27)

### Changed

- The embedding model is `onnx-community/granite-embedding-97m-multilingual-r2-ONNX` instead of `Xenova/multilingual-e5-small`. The first session after the update downloads it. The store keeps every memory and embeds them again on the next memory server start or with `reembed`.
- Prompt recall admits memories through one fitted gate for every language instead of English and Czech word lists. Memories carry recall questions in English and in the user's language.
- The agent notices corrections and remember requests itself, in any language. The English and Czech cue lists are gone.
- `memory_feedback` takes a verdict per id (`used`, `not_applicable`, `wrong`) in one call. A memory is demoted only on explicit verdicts, and demotions made earlier on silence are lifted.

### Added

- Recall after a failed Bash command brings back lessons anchored to that command, once per command head ([Recall on a failed Bash command](docs/recall.md#recall-on-a-failed-bash-command)).
- Before a Bash command, recall also matches memories anchored to the project paths the command names.
- `memory_search` finds hypothesis memories and shows their state.
- `memory_status` reports the verdict coverage of unpinned injections.
- `ACM_EMBED_DEADLINE_MS` sets how long a query embedding may take before recall falls back to keyword search.
- The `memory-curate` skill finds and merges duplicate memories, hypotheses included.

### Fixed

- Pinned constraints and preferences are no longer demoted for unused receipts, and the ones already demoted are reactivated.
- A relearned lesson revives its hypothesis memory instead of being stored again.

## 0.2.0 (2026-10-21)

- Pre-tool recall runs before `Read` too, for memories anchored to the file's path.
- `memory_list` browses memories by filter, read-only across projects. `memory_update` edits keywords and anchors with the store's checks.
- The `memory-curate` skill guides cleaning up the store.
- On a ticket branch, session start adds the memories keyed by the ticket id ([Branch-aware session start](docs/recall.md#branch-aware-session-start)).
- An opt-in [statusline badge](docs/statusline.md) on Claude Code.
- The store rejects recall keys the matchers can never hit, and import applies the same authoring rules.

## 0.1.1 (2026-10-15)

- The first session downloads the embedding model in the background. The `download_model` option turns it off, and the doctor shows a running download and its last failure.
- The session says when the plugin's npm dependencies are missing and how to install them.

## 0.1.0 (2026-10-14)

- First release, for Claude Code.
