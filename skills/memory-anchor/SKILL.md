---
name: memory-anchor
description: >
  Add anchors to procedures and constraints that have none, so they come back before the tool
  call they are about. Use when the user asks to anchor these memories or memory_status shows
  unanchored ones.
---

# Anchor procedures and constraints

Recall before a tool call matches anchors only, so a procedure or constraint without anchors never comes back there. Propose anchors and wait for the user's approval of each batch before you update a memory; never run this unattended.

1. Call `memory_status` and keep `unanchored` for the end.
2. List the backlog with `memory_list`: `state: "active"`, `anchored: false` and `kind: "procedure"`, then the same with `kind: "constraint"`; pass `next_cursor` as `before` for the next page. Procedures go first, because constraints come back at session start and procedures do not.
3. Read each memory with `memory_get` and propose the anchors of the moment its lesson applies, following [the authoring standard](../memory/references/authoring.md) (`memory/references/authoring.md`): the command head it is about, the path, directory prefix or basename it governs, the error code or class it explains. An extension or a tool name fires before every matching call, so propose one only when the lesson holds for all of them.
4. A lesson about working with the user, planning or writing that no command, file or error stands for comes back on prompts, not before a tool call. Skip it and give the reason; never invent an anchor to shorten the backlog.
5. Show at most 10 memories at a time, one line each: id, title and the proposed anchors, or skipped with the reason. After the user approves or edits the batch, apply it with `memory_update`, passing `anchors` only (it replaces the stored list), then show the next batch. Apply the rest without showing it only when the user says so.
6. Call `memory_status` again and report `unanchored` before and after, with the skipped memories, which it still counts.

A memory that `memory_list` finds only with `project: "all"` belongs to another project: anchor it from a session in its own project, or pass that repository's absolute path as `project_dir` to `memory_update`.
