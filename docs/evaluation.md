# Evaluation

How well recall works, measured at the host boundary. The numbers on this page come from one run of `npm run eval` and of the performance gates on 2026-11-25, on an Apple M4 Pro with Node 24.20.0. The [supersession, isolation and redaction](#supersession-isolation-and-redaction) numbers and the failed-command row of [Tool recall](#tool-recall) come from runs of `npm run eval` on 2026-12-27. The chart still shows the 2026-11-25 run, including the earlier failed-command numbers. [Rerun them](#rerun-the-evaluation) after any change to recall or the hooks.

![Hit rate, share of right lines and injections on negative cases for prompt, pre-tool and failed-command recall, with 95% Wilson intervals](images/recall-quality.png)

## Method

The eval stores a generated corpus of 296 memories across three made-up projects through the real MCP server, each memory with recall questions in English and Czech. It then runs `dist/hooks.js` as a separate process per event, as the host does, against labelled cases:

- A positive case has one right memory. A negative case has none, and the right answer is to inject nothing.
- Prompts: 480 positive and 327 negative, in English and Czech. The calibration split (240 positive, 207 negative) fits the prompt gate with `npm run eval:fit`. The confirmation split (240 positive, 120 negative) is held out and never used for fitting.
- Translated prompts: 100 prompts of the calibration split (60 positive, 40 negative) translated into German, Spanish, Polish and Japanese. The translations are never used for fitting, but their English sources are, so they measure how the gate carries across languages, not unseen questions.

Each table reports three shares, with a 95% Wilson interval where it matters:

| Column | Share of |
|---|---|
| Found | positive cases whose right memory was injected |
| Right lines | injected lines that are a case's right memory, over positive and negative cases together |
| Injects on negative | negative cases that injected any line |

## Prompt recall

| Prompts | Found | Right lines | Injects on negative |
|---|---|---|---|
| Held out, English and Czech | 57.5% (138/240), 51.2 to 63.6 | 82.1% (138/168), 75.7 to 87.2 | 1.7% (2/120), 0.5 to 5.9 |
| Held out, English | 66.7% (80/120), 57.8 to 74.5 | 81.6% (80/98) | 1/60 |
| Held out, Czech | 48.3% (58/120), 39.6 to 57.2 | 82.9% (58/70) | 1/60 |
| Calibration split, fitted on | 79.2% (190/240) | 92.2% (190/206) | 2.9% (6/207) |

The held-out negatives by kind: content-free prompts such as `ok` 0/30, off-topic questions 0/30, vague follow-ups 0/30, questions only another project can answer 2/30.

| Translated prompts | Found | Right lines | Injects on negative |
|---|---|---|---|
| English sources | 91.7% (55/60) | 93.2% (55/59) | 2/40 |
| German | 68.3% (41/60), 55.8 to 78.7 | 93.2% (41/44) | 0/40 |
| Spanish | 73.3% (44/60), 61.0 to 82.9 | 93.6% (44/47) | 1/40 |
| Polish | 58.3% (35/60), 45.7 to 69.9 | 85.4% (35/41) | 1/40 |
| Japanese | 48.3% (29/60), 36.2 to 60.7 | 87.9% (29/33) | 1/40 |

## Tool recall

| Event | Found | Right lines | Injects on negative |
|---|---|---|---|
| Before Bash, Edit, Write and Read | 84.1% (58/69), 73.7 to 90.9 | 62.4% (68/109), 53.0 to 70.9 | 0/57, upper bound 6.3% |
| Of which Read | 81.0% (17/21) | 58.3% (21/36) | 0/39 |
| After a failed Bash command | 72.2% (13/18), 49.1 to 87.5 | 58.3% (14/24), 38.8 to 75.5 | 17.9% (7/39), 9.0 to 32.7 |

Anchors that are directory prefixes or extensions (`internal/`, `.ts`) also match memories next to the right one, so before a tool call fewer than two thirds of the injected lines are the case's right memory.

After a failed command, a memory comes back through an anchor equal to a term of the error text or to the command. Matching the command is why 7 negative cases get a line, each the memory anchored on the failed command: a test that is meant to fail, for example, shows how to run the tests. The five misses: two exception classes without an `Error` suffix (`LockNotAvailable`, `UniqueViolation`) that never become terms, a server that prints `Address already in use` without the `EADDRINUSE` code, a lesson with no anchor, and a second failure of a command that had already shown its memory. Six of the negative failures carry secrets in the error text.

## Supersession, isolation and redaction

| Check | Result |
|---|---|
| A single-valued fact changed: the old value injected | 0/100 |
| A single-valued fact changed: the current value injected on the probe | 84/100 |
| Same key, different values in two projects: the other project's value injected | 0/48 |
| Same key, different values in two projects: the project's own value injected | 41/48 |
| A prompt from a subdirectory finds what it finds from the project root | 290/290 |
| The same prompt twice in one session: the second repeats none of the first's lines | 166/166 |
| A synthetic secret stored with `memory_store` is still in the title, abstract or content read back | 0/17 |

## Latency

![p95 latency of each hook against its budget, at 1,000 memories](images/hook-latency.png)

The performance gates in `tests/perf.test.ts` spawn each hook about 50 times against a store of 1,000 memories. Every hook is a fresh process: a prompt hook loads the embedding model and embeds the prompt each time, while the search itself takes 5 ms.

| Measure | p95 | Budget |
|---|---|---|
| Prompt recall, Claude Code | 617 ms | 750 ms |
| Prompt recall, Codex | 620 ms | 750 ms |
| Prompt recall, OpenCode, spawn to exit | 622 ms | 750 ms |
| Session start on a ticket branch | 67 ms | 300 ms |
| Before a Read | 62 ms | 300 ms |
| After a failed Bash command | 58 ms | 300 ms |
| Search inside the process | 5 ms | 100 ms |
| One `memory_list` page | 0.43 ms | 20 ms |

A cold first hook run took 632 ms against a 2 s budget. The gates are skipped in CI, where a shared CPU makes the numbers meaningless; see [Performance gates](development.md#performance-gates).

## Real sessions

The [real-session eval](development.md#real-session-eval) runs Claude Code 2.1.331 with a real model. The two baseline cases ran with `--runs 5` and the with-without ablation, the single-arm cases with their default 2 runs.

| Case | Model | Result |
|---|---|---|
| `pretool-procedure` | Haiku | ran `uv run pytest` in 5/5 runs with the plugin, 0/5 without |
| `supersession-current-fact` | Haiku | 0/5 in both arms, measured before its seeded memories carried recall questions and not run since |
| `capture-correction`, `capture-remember`, `capture-resolution`, `store-conflict-supersede`, `neutral-no-checkpoint` | Sonnet | 10/10 runs passed |
| `content-free-silent`, `cross-project-no-leak` | Haiku | 4/4 runs passed |

## Replay of past recall

`npm run replay` shows what a recall change would have done in your own past Claude Code sessions, before you ship it. It replays them through an old and a new build of the plugin and compares what each one shows.

### Run it

1. Run `npm test` once. It downloads the embedding model that the replay uses.
2. Take a consistent copy of your store. `<store>` is your `memory.sqlite` (see [Layout](storage.md#layout)) and `<copy>` a new file outside every data directory:

   ```bash
   sqlite3 "<store>" ".backup '<copy>'"
   ```

3. Run the replay from the clone:

   ```bash
   REPLAY_STORE="<copy>" REPLAY_OLD="<commit>" REPLAY_TRANSCRIPTS="$HOME/.claude/projects" npm run replay
   ```

| Variable | Value | Default |
|---|---|---|
| `REPLAY_STORE` | the copy. A live store, a file in a live data directory and a copy with a non-empty `-wal` file beside it are refused. | required |
| `REPLAY_OLD` | the old build: a commit of this clone, whose committed `dist/` is used | required |
| `REPLAY_NEW` | the new build, as a commit | your working tree, which the command builds first |
| `REPLAY_TRANSCRIPTS` | the `projects` folder of every Claude Code profile you work in, separated by `:` | required |
| `REPLAY_FROM` | where the replayed window starts, a UTC time such as `2026-12-10T00:00:00Z` | `2026-12-10T00:00:00.000Z` |
| `REPLAY_REPAIRS` | a JSON file of edits to stored memories, to [preview](#preview-a-repair) before you make them | no edits |

The window ends with the newest injection, recall event or verdict in the copy. A session is skipped when it started before the window, its project folder is gone or only its subagent transcripts are left. The run stops when the copy has a newer database schema than one of the builds can open, when more than 1% of the events of one type fail, or after one hour.

The results land in `eval-results/replay/`: `report.md`, `manifest.json`, `labels.md` and `labels-draw.json`.

### Preview a repair

See what new abstracts, anchors or recall questions would have done in your past sessions before you change a memory. Write the edits into a JSON file and name it in `REPLAY_REPAIRS`:

```bash
REPLAY_REPAIRS="<file>" REPLAY_STORE="<copy>" REPLAY_OLD="<commit>" REPLAY_TRANSCRIPTS="$HOME/.claude/projects" npm run replay
```

The file is a list with one entry per memory:

```json
[
  {
    "id": "01JGZX5N8Q4R7T2V9W3Y6A1B0C",
    "batch": 1,
    "basis": "2026-12-20T09:15:00.000Z",
    "decision": "open",
    "abstract": "When the export job times out, raise its batch limit first, because the default fits small accounts only.",
    "anchors": ["npm run export"],
    "questions": ["Why does the export time out?", "Which limit does the export job use?", "How do I export a large account?"]
  }
]
```

| Field | Value |
|---|---|
| `id` | the full memory id, once per file |
| `batch` | a whole number from 1, to group entries for review |
| `basis` | the memory's `updated_at` when you wrote the entry |
| `decision` | `open` or `approved`: the replay applies the entry. `rejected` or `left`: it does not. |
| `reason` | your note. Required for `left`, which holds no new text. |
| `written` | the memory's `updated_at` after you made the edit, only with `approved` |
| `abstract`, `anchors`, `questions` | the new text. `anchors` and `questions` replace the whole list. An `open` or `approved` entry needs at least one of the three. |

The edits go into the new build's temporary copy only. The replay writes them into no store, neither yours nor the copy you named, so make the edits you want to keep with `memory_update`. The old build runs without them. To see the edits alone, set `REPLAY_OLD` to a commit that recalls the same way as your working tree.

The run stops before the replay when the file is not a JSON list, an id is repeated, a field is unknown or not usable, an abstract is cut or longer than 200 characters, or redaction would change a text. The error names the entry and the field, never the text. An anchor that is too broad to be stored does not stop the run: its memory is listed in the report under "Active memories with an anchor above the limit".

### Read the report

"Before values" answers six questions about the old build and the store, such as whether recall stays silent when it should and whether the checkpoint leads to a lesson. A value that cannot be computed says `not measured` and why.

"Old build against new build" counts the lines and repeated lines per event type. Then it sorts each pair of one memory and one session into a row:

| Row | Meaning |
|---|---|
| Used, kept or lost | Claude marked the memory used. The new build still shows it, or no longer does. Check the lost ones first; the report lists them. |
| Not applicable, kept or gone | Claude marked it not applicable. Gone means the new build drops that noise. |
| Wrong, kept or gone | Claude marked it wrong. |
| No verdict, kept or gone | Claude gave no verdict. |
| Only in the new build | The old build never showed it. With or without a verdict from the real session. |
| Kept, first shown at another event | Both builds show it, first at different moments. These pairs are also in the kept rows. |

Further tables count lines and events rather than pairs:

| Table or row | Meaning |
|---|---|
| Lines by their own event | Lines that only one build shows, under the event that shows them, split by the verdict the memory got in that session. |
| Events with a line | For each event type, how many events were replayed, at how many of them each build shows a line, and what share of its judged lines Claude marked not applicable. |
| User rules never shown at a session start | Your user-scope constraints and preferences older than the window that no replayed session start shows. |
| Labelled moments missed by one build only | In "Labelled moments", after you [label](#label-the-moments): the moments where one build misses a needed memory and the other does not. With fewer than 6 of them the row reads `no evidence`, because even a one-sided split that small can be chance. A line shown again changes no labelled moment, since the memory already counts as shown there. |
| Muted | A column of the list of lost used memories: whether the new build [muted a trigger](recall.md#muted-triggers) of that memory in the window, and how often. |
| Muted triggers | The triggers muted at the end of the window: memory id, event, sessions judged and sessions used. |
| Stored anchors above 5 of 100 tool calls | The anchors of active memories that are too broad to be stored, counted against the tool calls in the new build's store, and how many memories hold them. With fewer than 1,000 recorded calls it says `not measured`. |
| Active memories with an anchor above the limit | The ids of the memories counted in the row above. |
| Repairs applied, Repairs not in the store copy | In the "Input" table: how many [edits](#preview-a-repair) the new build got, and how many name a memory that your copy does not hold. `none given` without a file. |
| The noisiest memories, old and new | The 20 memories with the most not applicable verdicts before tool calls: their lines before tool calls in each build, and how many of those Claude marked used or not applicable. The sentence below the table gives their share of all not applicable lines before tool calls. |
| Anchors of the noisiest memories, old build | For each anchor of these memories, by its position in the stored list: in how many sessions a line it brought was judged, and in how many it was used. An anchor with many judged and few used sessions is the one to narrow. |
| Rows kept by the schema change | For `memories`, `verdicts`, `injections` and `recall_events` of your copy: the number of rows, and whether opening it with the new build leaves the old columns unchanged. |

The report gives no single score. A verdict is Claude's own opinion, a build that shows less raises the used share by itself, and a line only the new build shows has no verdict of its own.

"How well the old build matches the past" gives the share of recorded lines that the old build shows again at the same event. It tells you how closely the replay reconstructs your sessions; it is not a pass mark. Where the share is low, trust the comparison for that event type less. An old build other than the one your sessions ran lowers it too.

### Replay the checkpoint moments

`npm run replay:signals` shows which [checkpoint moments](capture.md#capture-moments-and-the-stop-checkpoint) a change to command naming keeps, renames or drops. It replays the passed and failed Bash commands of your past sessions through the old and the new build. It takes the variables of [Run it](#run-it) and needs no model:

```bash
REPLAY_STORE="<copy>" REPLAY_OLD="<commit>" REPLAY_TRANSCRIPTS="$HOME/.claude/projects" npm run replay:signals
```

The result is `eval-results/replay/signals.md`. Its first table puts each moment of the old build in the first row that fits:

| Row | Meaning |
|---|---|
| same name, same pass | The new build opens the moment at the same passed call, under the same name. |
| renamed, same pass | The same passed call, under another name. |
| no real command | The new build finds no command name in the failed or the passed call. |
| failed command resolved at another pass | The new build opens a moment for the failed command, at another call. |
| failed and passed were different commands | The new build names the two calls differently, so the old moment joined two commands. |
| unexplained | Both calls have one name in the new build, yet it opens no moment. This must be 0, otherwise the command exits with an error. |
| Sum, all moments of the old build | The six rows above added up. |
| Moments only the new build opens | New moments that match none of the old ones. |

The other tables compare the old and the new build:

| Row | Meaning |
|---|---|
| error terms | Moments whose failure printed something recall can search for, such as an exception name or an error code. |
| other exit, no terms | Moments after a failure without such a term, with an exit code other than 1. |
| exit 1 with output, exit 1 without output | Moments after a failure without such a term, with exit code 1. |
| All moments | Every moment the build opens. |
| Failures without a command name | Failed calls that can open no moment. |
| Failures named by a shell word | Failed calls named by a word such as `done` or `if` instead of a command. |

The "Input" table also counts the moments your store recorded in the window. They come from the builds you had installed then, so they show how close the replay comes to the past.

### Label the moments

The first run writes `labels.md`: up to 36 moments from your sessions, each with memories that the old build showed there or that a search found. Times are UTC.

- Change `[ ]` to `[x]` for every memory Claude should have known at that moment.
- Tick "nothing needed here" alone when no memory would have helped.
- Tick "something else was missing" when a memory that is not listed would have helped. It can stand beside ticked memories.
- A moment with nothing ticked counts as not judged. You may delete it with its heading. Keep the other headings and the memory ids as they are.

Run the same command again to score your ticks. The report then says in how many judged moments each build misses a needed memory. The replay never overwrites `labels.md`, so your ticks survive every run. Keep `labels-draw.json` beside it. Score against the same copy and `REPLAY_FROM`, or moments that are no longer replayed drop out of the score. To draw a new sheet, delete `labels.md`.

### Limits

- Work done after you took the copy is not replayed.
- Both builds match against today's texts and anchors, because the store overwrites earlier versions.
- A correct call that the newer checkpoint would have you save after a failed command is not in your copy, so the replay cannot show it coming back.
- The transcripts hold no session start after a compaction, so recall at that moment is not measured.
- Claude Code deletes transcripts after 30 days by default ([`cleanupPeriodDays`](https://code.claude.com/docs/en/settings-reference#cleanupperioddays)), so older sessions cannot be replayed.
- Codex and OpenCode sessions are not replayed.

### Privacy

`labels.md` holds your prompts, commands, error texts, folder names and memory abstracts. Secrets that the redaction rules recognise are masked and the rest of the text is not, so do not share it. It stays in `eval-results/`, which git ignores, and the run refuses an output folder that git would track. `report.md` holds counts, memory ids and input and build identifiers, with no prompt, command or memory text. `manifest.json` lists session ids. `signals.md` holds counts, the replayed window and the two build names, with no prompt, command or memory text. Your repairs file holds memory text; keep it outside the repository and readable by you alone. Your store copy holds every memory. Delete both when you are done.

## Rerun the evaluation

```bash
npm run eval
```

It builds `dist/`, runs every suite, prints the metrics and appends one record per case and per suite to `eval-results/results.jsonl`.

```bash
npm run eval:fit
```

It refits the prompt gate on the calibration split; the weights and the threshold live in `src/calibration.ts`.

```bash
npx vitest run tests/perf.test.ts
```

It runs the performance gates alone and prints every p95 next to its budget. Update this page when the numbers change.
