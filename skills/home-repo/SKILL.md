---
name: home-repo
description: "Operate a Home Repo with the home-repo CLI (home-repo.yaml, child repos under repos/, generated AGENTS.md and CLAUDE.md, shared skills). Use when initializing a Home Repo, adding, adopting, importing, or removing child repos, importing skills from child repos, syncing repos, docs, or skills, running preflight before cross-repo work, or diagnosing problems with status or doctor."
---

# home-repo

A Home Repo keeps shared agent docs and skills at its root and clones child repos under `repos/`, which is gitignored. `home-repo.yaml` is the source of truth. The CLI generates the `.gitignore` block, the repo list in `AGENTS.md`, `CLAUDE.md`, area files, and skill links from it.

Run `home-repo <command>`, or `npx @dkimura/home-repo-cli <command>` when it is not installed. `init` writes into the current directory. Other commands use the nearest `home-repo.yaml` in the current directory or its parents. Run `home-repo <command> --help` for the full flag list. This skill covers which command to run and when.

## Guardrails

- Never hand-edit generated content. Put your own text outside these blocks and files:
  - the block between `<!-- home-repo:other-repos:start -->` and `<!-- home-repo:other-repos:end -->` in `AGENTS.md`, and in `CLAUDE.md` in `mirror` mode
  - files in `docs/areas/` that start with `<!-- home-repo:generated -->`
  - the block between `# home-repo:start` and `# home-repo:end` in `.gitignore`
- Change the `repos` list only with `add`, `adopt`, `import`, and `remove`. They validate the manifest and regenerate docs.
- No command edits `reposDir`, `claude`, `skills`, or the fields of an existing repo. Edit those in `home-repo.yaml`, then run `home-repo docs generate` and `home-repo doctor`. `home-repo schema` prints the JSON Schema for the file.
- Preview before you write. Pass `--dry-run` to `sync`, `adopt`, `docs generate`, or `skills sync`. Run `import` and `skills import` without `--apply` first.
- Pass `--json` when you read results. `init`, `add`, `remove`, and `schema` have no `--json`.
- Ask the user before you run `home-repo remove <name> --delete-files --force`. `--force` skips the check for uncommitted changes, unpushed commits, stashes, ignored local secret files (`.env`, `.envrc`, `.npmrc`, `.netrc`), and origin mismatch, then deletes the clone. Out-of-boundary or symlinked delete targets are always refused, even with `--force`.
- Ask the user before you run `home-repo init --force` in an existing Home Repo. It resets `home-repo.yaml` to defaults with an empty `repos` list.
- Run `home-repo sync` without `--pull` by default. It fetches but never changes the working tree or branch of an existing clone. Add `--pull` only when the user wants local branches updated.

## Set up and register repos

```bash
home-repo init
home-repo add <git-url> --desc "<what it is>" --area <area>
home-repo adopt --dry-run --json
home-repo import --from <dir> --json
home-repo import --from <dir> --apply
```

- `init` writes `home-repo.yaml`, `AGENTS.md`, `CLAUDE.md`, `.gitignore`, and `skills/`. `--no-claude` skips `CLAUDE.md`.
- `add` infers the name from the URL, clones into `repos/`, and updates docs. Use `--name` to set the name and `--no-sync` to only edit the manifest.
- `adopt` registers git repos already in `repos/` that the manifest does not list. It writes unless you pass `--dry-run`, and it skips repos with no `origin` remote.
- `import` scans `<dir>`, for example a ghq root, and only previews unless you pass `--apply`. `--apply` registers the repos and clones fresh copies into `repos/`. Add `--no-clone` to register without cloning. The scanned directories are never moved.
- An `import` row with status `name-conflict` means the inferred name is taken. Add that repo with `home-repo add <url> --name <other-name>`.
- `home-repo remove <name>` drops the entry and regenerates docs. The clone stays on disk unless you pass `--delete-files`, which refuses to delete a clone that has local work.

## Before cross-repo work

```bash
home-repo preflight --json
```

`preflight` checks each cloned repo's `origin` remote and fetches it, then reports a severity for each repo and for the docs. A repo is an `error` when its `origin` mismatches `home-repo.yaml`, its working tree is dirty, it is behind its remote, or it is not on the `branch` set in `home-repo.yaml`. Out-of-date docs are also an `error`. A repo that is not cloned, is ahead of its remote, or has no upstream is a `warn`. The command exits 1 when `ok` is false. `ok` is false when any check is `error`, or with `--strict`, when any check is `warn`. Use `--no-fetch` offline. Pass `--area <area>` once for each area to check only the repos in those areas.

Report dirty or diverged repos to the user. Do not stash, reset, or commit in a child repo unless the user asks.

## Sync

```bash
home-repo sync --dry-run --json
home-repo sync
home-repo sync --pull --json
```

- `sync` clones missing repos, runs `git fetch --prune` in the others, updates `.gitignore` and docs, syncs skills, and prunes stale skill links that home-repo created.
- `--pull` also fast-forwards clean repos that have an upstream (`pulled` when commits were merged, `up-to-date` when already current). It skips dirty or diverged repos instead of merging, and the command still exits 0. Read `repos[].action` and `repos[].detail` in the `--json` output.
- `sync` exits 1 only when a repo has `action: "failed"`.
- Limit the work with `--repos-only`, `--docs-only`, or `--skills-only`. `--area <area>` limits only the repo step.

## Inspect and diagnose

```bash
home-repo status --json
home-repo doctor --json
home-repo docs generate --check
```

- `status` shows each repo's branch, dirty state, ahead and behind counts, and upstream, plus `docsOutOfDate`. Its exit code does not reflect repo state. Filter with `--area` or `--dirty-only`.
- `doctor` checks git, `home-repo.yaml`, the `.gitignore` block, docs, uncloned repos, cloned repo `origin` URLs, unregistered directories in `repos/`, skill frontmatter, broken skill symlinks, and the `CLAUDE.md` symlink. It exits 1 only on an `error`.
- Fix doctor warnings with these commands: `home-repo docs generate` for docs, `home-repo adopt` for unregistered directories that are git repos with an `origin` remote, `home-repo sync` for uncloned repos or the `.gitignore` block, and `home-repo skills sync --prune` for broken skill links.
- `docs generate --check` exits 1 when generated docs are out of date, so use it as the CI gate. `doctor` reports the same drift only as a warning.

## Shared skills

Each shared skill is `skills/<name>/SKILL.md` with `name` and `description` in its YAML frontmatter. Edit skills there. The sync targets (`.claude/skills` and `.agents/skills` by default) hold links or copies.

```bash
home-repo skills import --json
home-repo skills import --apply
home-repo skills validate --json
home-repo skills sync --dry-run --json
home-repo skills sync --prune
home-repo skills list --json
```

- `skills import` scans cloned child repos (`skills`, `.claude/skills`, `.agents/skills`, plus configured skill target directories) and previews by default. Pass `--apply` to copy non-conflicting valid skills into `skills/`. Child repo files are never modified or deleted, and `.git`, `.home-repo-managed`, `node_modules`, `.DS_Store`, `.env`, `.envrc`, `.npmrc`, and `.netrc` files are excluded from copies.
- `skills import` skips `exists-same`, `exists-conflict`, `repo-conflict`, and `invalid` items safely and exits 0; it exits 1 only on fatal errors (such as an unknown `--repo`) or when any copy ends as `failed`.
- Use `--repo <name>` and `--skill <name>` (both repeatable; `--skill` matches either the directory name or frontmatter `name`) to resolve cross-repo `repo-conflict` items. Identical copies within the same repo are deduplicated automatically; differing copies within the same repo must be reconciled in that repo first. Ask the user before replacing or renaming an existing Home Repo skill on `exists-conflict`. Run `skills validate` and `skills sync` after importing.
- `skills sync` validates skills before syncing and reports invalid or duplicate-name skills as `skipped-invalid` without creating new links/copies or pruning existing managed ones. Run `skills validate` to inspect full validation errors.
- `skills sync` removes stale links only with `--prune`. `home-repo sync` always prunes them.
- `skills sync` reports a target entry that home-repo did not create as `skipped-conflict` and leaves it in place. Ask the user before you remove or rename it.
