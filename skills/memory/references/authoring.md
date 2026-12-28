# Memory authoring standard

The server rejects what recall cannot match and names the fix. (guidance) is not checked.

| Field | Limit | Form | Good | Bad |
|---|---|---|---|---|
| title | 200 characters | the lesson, briefly (guidance) | `Run backend tests with uv run pytest -q` | `Note` |
| abstract | 200 characters | `When X, do Y, because Z` (guidance); required when the first sentence of content is longer | `When testing, use uv run pytest, because pytest misses plugins` | the title repeated |
| content | 32000 characters | English, one topic, insight first, then the reason (guidance) | `Tests need Postgres: the ledger uses advisory locks.` | a pasted log |
| conflict_key | 120 characters | `namespace.topic`, lowercase, dotted, namespace from the table below; the area, not the project (guidance) | `test.command.backend` | `billing.test_command` |
| cardinality + value_text | 200 characters | `single` with the current value; `multi` when values coexist | `single`, `PostgreSQL 15` | `single` without a value |
| keywords | 300 characters | lower-case terms, each once, identifiers as written (guidance) | `pytest fixtures xdist docker` | `Tests, tests, TESTS` |
| anchors | 20 anchors | each one of the forms below, at most 200 characters, listed once | `pytest`, `billing/tax.py` | `/Users/me/app/billing/tax.py` |
| questions | 1–8, 200 characters each | prompts a user would type; required | `How do I run backend tests?` | the answer |
| scope | — | `user` only for what holds in every project (guidance) | `user` for an editor preference | `user` for one project's database |

## Anchors

An anchor matches exactly what a hook derives before the tool call:

- before Bash, a command head of at most 3 words (`pytest`, `git commit`, `docker exec django`), also inside `bash -c`;
- before Read, Edit or Write, the tool name, the project-relative path (`billing/tax.py`), a directory prefix ending in `/` (`migrations/versions/`), the basename with or without its extension (`pyproject.toml`, `Dockerfile`) or an extension (`.vue`); keep an extension for rules about every such file (guidance);
- an upper-case ticket id as in the branch (`TOUCH-4945`);
- an error code or class name (`ENOENT`).

Anchor a path of more than 3 space-separated words by directory or extension.

An anchor matching more than 5 of 100 recent tool calls is refused; narrow `.py` to `migrations/versions/`.

Good anchors: `pytest` `git commit` `uv run pytest` `billing/tax.py` `migrations/versions/` `pyproject.toml` `Dockerfile` `.vue` `pages/[id].vue` `TOUCH-4945` `ENOENT` `ModuleNotFoundError`
Bad anchors: `/Users/me/app/billing/tax.py` `./scripts/release.sh` `billing\tax.py` `src/*.ts` `uv run pytest tests/test_tax.py` `touch-4945`

## Conflict key namespaces

| Namespace | Area | Example |
|---|---|---|
| `project` | business rules; the catch-all | `project.primary_database` |
| `build` | compiling, bundling, linting, type checks, CI, code generation | `build.lint_command` |
| `test` | test commands, data, style, mocks, benchmarks | `test.command.backend` |
| `deploy` | targets, releases, infrastructure, operations, monitoring | `deploy.target` |
| `db` | schema, migrations, queries, storage, caches, retention | `db.migration_tool` |
| `api` | HTTP and message contracts, external integrations | `api.request_timeout` |
| `code` | conventions, architecture, libraries, error-handling style | `code.http_client` |
| `git` | branches, commits, pull requests, tags, changelog | `git.branch_policy` |
| `tool` | local tooling: package manager, dev servers, editor | `tool.package_manager` |
| `team` | reviewers, approvals | `team.reviewers` |
| `user` | the user's own preferences | `user.typescript_any` |
| `error` | failure causes, error signatures | `error.sqlite_busy.wal_lock` |
| `ticket` | facts tied to one ticket | `ticket.touch_4945` |

Good keys: `project.primary_database` `test.command.backend` `team.reviewers` `deploy.target` `error.sqlite_busy.wal_lock` `user.typescript_any`
Bad keys: `database` `billing.tax_rounding` `Project.Primary` `project..database` `test.Command`
