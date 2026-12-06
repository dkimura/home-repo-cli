# home-repo-cli

A declarative CLI for managing a sandbox-friendly [Home Repo Pattern](https://www.aihero.dev/the-home-repo-pattern).

Keep your shared skills, `AGENTS.md` / `CLAUDE.md`, and cross-repo docs in one Home Repo, while cloning child repositories under the Home Repo (gitignored) so coding agents stay inside a single workspace boundary.

## Features

- **Declarative manifest (`home-repo.yaml`)**: Single source of truth for child repos, areas, agent docs, and shared skills.
- **Sandbox-friendly layout**: Clones all child repos under `repos/` (configurable) and manages `.gitignore` blocks automatically.
- **Non-destructive doc generation**: Updates only the `<!-- home-repo:other-repos:start -->` ... `<!-- home-repo:other-repos:end -->` section in `AGENTS.md`, plus `CLAUDE.md` (`pointer`, `mirror`, or `symlink` mode).
- **Progressive disclosure**: Automatically splits pointers into per-area files under `docs/areas/<area>.md` once repo count exceeds 20, and cleans up stale generated files.
- **Shared skills management**: Discovers `skills/<name>/SKILL.md`, validates frontmatter and unique names, imports existing skills from cloned child repos (`skills import`), and syncs to agent harness targets (`.claude/skills`, `.agents/skills`) via relative symlinks or copy mode without touching unmanaged external skills.
- **Safe git sync & diagnostics**: `sync` defaults to `fetch --prune` (`--pull` only fast-forwards clean repos); `doctor` audits git, config, `.gitignore`, docs, unregistered dirs, skills, and broken symlinks.

## Quick Start

Run directly via `npx` / `bunx`, or install globally:

```bash
npx @dkimura/home-repo-cli init
# or
bunx @dkimura/home-repo-cli init
# or install globally
npm install -g @dkimura/home-repo-cli
```

```bash
# Initialize a Home Repo in the current directory
home-repo init

# Register a child repository (clones into repos/ and updates AGENTS.md)
home-repo add git@github.com:acme/storefront.git \
  --desc "Next.js customer storefront. Read its AGENTS.md before changing it." \
  --area storefront

# Sync all child repos, .gitignore, agent docs, and shared skills
home-repo sync

# Check repository and documentation status
home-repo status

# Run full health diagnostics
home-repo doctor
```

## Commands

Pass `-C, --cwd <dir>` before any subcommand to run as if started in `<dir>`.

| Command | Description |
| --- | --- |
| `home-repo init [--no-claude] [--force]` | Initialize `home-repo.yaml`, `AGENTS.md`, `CLAUDE.md`, `.gitignore`, and `skills/` |
| `home-repo add <url> [options]` | Add a child repo (`--name`, `--desc`, `--area`, `--branch`, `--path`, `--no-sync`) |
| `home-repo adopt [--area <name>] [--dry-run] [--json]` | Register unregistered git repos already present under `repos/` |
| `home-repo import --from <dir> [--apply] [--no-clone] [--area <name>] [--max-depth <n>] [--json]` | Scan `<dir>` (including `<dir>` itself if it is a git repo, plus child directories up to `--max-depth`, stopping at each discovered child git repo) and import into `repos/` |
| `home-repo remove <name> [--delete-files] [--force]` | Remove a child repo from manifest (blocks deleting dirty/unpushed clones unless `--force`) |
| `home-repo sync [options]` | Sync repos, `.gitignore`, docs, and skills (`--pull`, `--no-prune`, `--area <name>`, `--repos-only`, `--docs-only`, `--skills-only`, `--dry-run`, `--json`, `--concurrency <1-32>`) |
| `home-repo status [--json] [--area <name>] [--dirty-only]` | Show status of child repos and generated docs |
| `home-repo preflight [--no-fetch] [--strict] [--area <name>] [--json]` | Verify repos (clean, up to date, branch match) and docs before cross-repo work |
| `home-repo docs generate [--check] [--dry-run] [--json]` | Regenerate `AGENTS.md`, `CLAUDE.md`, and area files (`--check` exits non-zero on drift) |
| `home-repo skills list [--json]` | List shared skills and target sync state |
| `home-repo skills import [--apply] [--repo <name>] [--skill <name>] [--json]` | Scan cloned child repos for skills and copy non-conflicting candidates into `skills/` |
| `home-repo skills sync [--prune] [--dry-run] [--json]` | Sync `skills/` to configured harness targets |
| `home-repo skills validate [--json]` | Validate `SKILL.md` presence, YAML frontmatter, and unique names |
| `home-repo doctor [--json]` | Run health checks across environment, config, docs, repos, and skills |
| `home-repo schema [--out <file>]` | Output JSON Schema for `home-repo.yaml` editor validation & autocomplete |

## Manifest Example (`home-repo.yaml`)

All top-level keys are optional. `home-repo init` starts with just:

```yaml
repos: {}
```

Typical manifest (use a plain URL string when no extra fields are needed):

```yaml
repos:
  storefront:
    url: git@github.com:acme/storefront.git
    area: storefront
    description: Next.js customer storefront. Read its AGENTS.md before changing it.
  mobile:
    url: git@github.com:acme/mobile.git
    area: storefront
  docs-site: git@github.com:acme/docs-site.git
```

Optional overrides (only write what differs from defaults):

```yaml
reposDir: repos # default: "repos"
claude: pointer # "pointer" (default) | "mirror" | "symlink" | false
skills:
  mode: symlink # "symlink" (default) | "copy"
  targets:
    - .claude/skills
    - .agents/skills
repos:
  storefront:
    url: git@github.com:acme/storefront.git
    area: storefront
    description: Next.js customer storefront
    branch: main
    path: apps/storefront
```

Conventions (not configured in YAML): `AGENTS.md` is the primary agent doc, `docs/areas/` is used for progressive disclosure above 20 repos, `skills/` is the shared skills source directory, and `reposDir` plus `skills.targets` are gitignored automatically. Tune git concurrency with `--concurrency` (`1-32`) or `HOME_REPO_CONCURRENCY`, and git command timeout with `HOME_REPO_GIT_TIMEOUT_MS` (default `120000` ms).

## Agent Skill

This repository includes an Agent Skill at [`skills/home-repo/SKILL.md`](skills/home-repo/SKILL.md). It tells coding agents which `home-repo` command to run for each task, when to preview with `--dry-run` or `--json`, and which generated files not to edit by hand.

Install it with the `skills` CLI:

```bash
npx skills add dkimura/home-repo-cli
```

Or manage it as a shared skill of your Home Repo. Copy `skills/home-repo/` from a clone of this repository into the Home Repo's `skills/` directory, then sync it to the agent directories:

```bash
cp -R /path/to/home-repo-cli/skills/home-repo skills/
home-repo skills validate
home-repo skills sync
```

The npm package includes `skills/home-repo/SKILL.md`. Use one install method per Home Repo. If `.claude/skills/home-repo` or `.agents/skills/home-repo` already exists and `home-repo` did not create it, `home-repo skills sync` reports `skipped-conflict` and leaves it in place.

## Platform Support

- **0.x supports macOS and Linux** (including WSL). Native Windows is not currently supported.
- Requires **Node.js >= 24** (or **Bun >= 1.1**) and `git`.

## Development

Requires [mise](https://mise.jdx.dev/) (pins `bun`, `hk`, `node`, and `pkl` via `mise.toml`).

```bash
mise install
hk install --mise  # Install pre-commit / pre-push git hooks (oxlint + oxfmt)
bun install
bun test
bun run check      # oxlint --type-aware --type-check --deny-warnings + oxfmt --check
bun run fmt        # oxfmt --write .
bun run build      # bundle CLI to dist/index.js
```
