import type { Command } from "commander";

import type { HomeRepoConfig, RepoEntry } from "../core/config.ts";
import {
  getRepoRelativePath,
  MAX_CONCURRENCY,
  resolveDefaultConcurrency,
} from "../core/config.ts";
import { applyDocsChanges, planDocsChanges } from "../core/docs.ts";
import {
  cloneRepo,
  fetchRepo,
  isGitRepo,
  pullFastForward,
} from "../core/git.ts";
import { syncGitignore } from "../core/gitignore.ts";
import type { SkillSyncAction } from "../core/skills.ts";
import { syncSkills } from "../core/skills.ts";
import { mapWithConcurrency } from "../utils/concurrency.ts";
import { redactGitUrl, resolveSafePath } from "../utils/paths.ts";
import {
  canonicalizeLocalGitSource,
  collectRepeatableOption,
  filterReposByArea,
  loadHomeRepoContext,
  parsePositiveIntOption,
  resolveCommandCwd,
  verifyRepoOrigin,
} from "./shared.ts";

export interface SyncOptions {
  pull?: boolean;
  prune?: boolean;
  reposOnly?: boolean;
  docsOnly?: boolean;
  skillsOnly?: boolean;
  area?: string[];
  dryRun?: boolean;
  json?: boolean;
  concurrency?: number;
  cwd?: string;
}

const UP_TO_DATE_ACTION = "up-to-date" as const;

export const REPO_SYNC_ACTIONS = [
  "cloned",
  "fetched",
  "pulled",
  UP_TO_DATE_ACTION,
  "skipped",
  "failed",
  "would-clone",
  "would-sync",
] as const;

export type RepoSyncActionKind = (typeof REPO_SYNC_ACTIONS)[number];

export interface RepoSyncOutcome {
  name: string;
  relPath: string;
  action: RepoSyncActionKind;
  detail?: string;
}

export interface SyncSummary {
  repos: RepoSyncOutcome[];
  gitignoreChanged: boolean;
  docsChanged: number;
  skillsActions: SkillSyncAction[];
  hasErrors: boolean;
}

const getDryRunDetail = (exists: boolean, pull: boolean, url: string) => {
  if (!exists) {
    return redactGitUrl(url);
  }

  return pull ? "fetch + pull --ff-only" : "fetch --prune";
};

const formatDetailSuffix = (detail?: string) =>
  detail !== undefined && detail !== "" ? ` (${detail})` : "";

const mapPullResultToOutcome = (
  name: string,
  relPath: string,
  pullRes: Awaited<ReturnType<typeof pullFastForward>>
) => {
  if (pullRes.status === "pulled") {
    return { name, relPath, action: "pulled" } satisfies RepoSyncOutcome;
  }

  if (pullRes.status === UP_TO_DATE_ACTION) {
    return {
      name,
      relPath,
      action: UP_TO_DATE_ACTION,
    } satisfies RepoSyncOutcome;
  }

  if (pullRes.status === "skipped-dirty") {
    return {
      name,
      relPath,
      action: "skipped",
      detail: "fetched; skipped pull (working tree is dirty)",
    } satisfies RepoSyncOutcome;
  }

  if (pullRes.status === "skipped-no-upstream") {
    return {
      name,
      relPath,
      action: "fetched",
      detail: "no upstream configured",
    } satisfies RepoSyncOutcome;
  }

  if (pullRes.status === "skipped-upstream-gone") {
    return {
      name,
      relPath,
      action: "skipped",
      detail: "fetched; skipped pull (upstream branch is gone)",
    } satisfies RepoSyncOutcome;
  }

  if (pullRes.status === "skipped-non-origin-upstream") {
    return {
      name,
      relPath,
      action: "skipped",
      detail: `fetched; skipped pull (upstream "${pullRes.upstream}" is not on origin)`,
    } satisfies RepoSyncOutcome;
  }

  if (pullRes.status === "failed") {
    return {
      name,
      relPath,
      action: "failed",
      detail: pullRes.message,
    } satisfies RepoSyncOutcome;
  }

  return {
    name,
    relPath,
    action: "skipped",
    detail: "fetched; skipped pull (not fast-forwardable)",
  } satisfies RepoSyncOutcome;
};

const syncSingleRepo = async (
  rootDir: string,
  config: HomeRepoConfig,
  repo: RepoEntry,
  dryRun: boolean,
  pull: boolean
) => {
  const relPath = getRepoRelativePath(config, repo);
  const targetDir = resolveSafePath(rootDir, relPath);

  const [effectiveUrl, exists] = await Promise.all([
    canonicalizeLocalGitSource(repo.url, rootDir),
    isGitRepo(targetDir),
  ]);

  if (dryRun) {
    return {
      relPath,
      action: exists ? "would-sync" : "would-clone",
      detail: getDryRunDetail(exists, pull, effectiveUrl),
      name: repo.name,
    } satisfies RepoSyncOutcome;
  }

  try {
    if (!exists) {
      await cloneRepo(effectiveUrl, targetDir, repo.branch);

      return {
        relPath,
        action: "cloned",
        name: repo.name,
      } satisfies RepoSyncOutcome;
    }

    const originCheck = await verifyRepoOrigin(targetDir, repo.url, rootDir);

    if (!originCheck.ok) {
      return {
        relPath,
        action: "failed",
        detail: originCheck.detail,
        name: repo.name,
      } satisfies RepoSyncOutcome;
    }

    await fetchRepo(targetDir);

    if (pull) {
      const pullRes = await pullFastForward(targetDir);

      return mapPullResultToOutcome(repo.name, relPath, pullRes);
    }

    return {
      relPath,
      action: "fetched",
      name: repo.name,
    } satisfies RepoSyncOutcome;
  } catch (error) {
    return {
      relPath,
      action: "failed",
      detail: error instanceof Error ? error.message : String(error),
      name: repo.name,
    } satisfies RepoSyncOutcome;
  }
};

const syncReposPhase = async (
  rootDir: string,
  config: HomeRepoConfig,
  targetRepos: readonly RepoEntry[],
  options: {
    concurrency: number;
    dryRun: boolean;
    pull: boolean;
    prefix: string;
    quiet: boolean;
  }
) => {
  const outcomes = await mapWithConcurrency(
    targetRepos,
    options.concurrency,
    async (repo) =>
      await syncSingleRepo(rootDir, config, repo, options.dryRun, options.pull)
  );

  if (options.quiet) {
    return outcomes;
  }

  if (outcomes.length === 0) {
    console.log("No repositories configured in home-repo.yaml.");

    return outcomes;
  }

  console.log(`${options.prefix}Repositories (${outcomes.length}):`);

  for (const outcome of outcomes) {
    const detail = formatDetailSuffix(outcome.detail);
    console.log(
      `  [${outcome.action}] ${outcome.name} -> ${outcome.relPath}${detail}`
    );
  }

  return outcomes;
};

const syncDocsPhase = async (
  rootDir: string,
  config: HomeRepoConfig,
  dryRun: boolean,
  prefix: string,
  quiet: boolean
) => {
  const gitignoreRes = await syncGitignore(rootDir, config, dryRun);

  if (!quiet && gitignoreRes.changed) {
    console.log(
      `${prefix}.gitignore (${gitignoreRes.created ? "created" : "updated"})`
    );
  }

  const docChanges = await planDocsChanges(rootDir, config);
  await applyDocsChanges(docChanges, dryRun);
  const pendingDocs = docChanges.filter((c) => c.action !== "unchanged");

  if (!quiet) {
    for (const change of pendingDocs) {
      console.log(`${prefix}${change.relativePath} (${change.action})`);
    }
  }

  return {
    docsChanged: pendingDocs.length,
    gitignoreChanged: gitignoreRes.changed,
  };
};

const syncSkillsPhase = async (
  rootDir: string,
  config: HomeRepoConfig,
  dryRun: boolean,
  prune: boolean,
  prefix: string,
  quiet: boolean
) => {
  const actions = await syncSkills(rootDir, config, {
    dryRun,
    prune,
  });

  if (!quiet) {
    const changedSkills = actions.filter((a) => a.action !== "unchanged");

    for (const act of changedSkills) {
      const detail = formatDetailSuffix(act.detail);
      console.log(
        `${prefix}[skill:${act.action}] ${act.skill} -> ${act.target}${detail}`
      );
    }
  }

  return actions;
};

export const runSync = async (options: SyncOptions) => {
  const { config, rootDir } = await loadHomeRepoContext(options.cwd);
  const targetRepos = filterReposByArea(config, options.area);

  if (
    options.concurrency !== undefined &&
    (!Number.isSafeInteger(options.concurrency) ||
      options.concurrency < 1 ||
      options.concurrency > MAX_CONCURRENCY)
  ) {
    throw new Error(
      `--concurrency must be an integer between 1 and ${MAX_CONCURRENCY}`
    );
  }

  const dryRun = Boolean(options.dryRun);
  const pull = options.pull === true;
  const prune = options.prune !== false;
  const quiet = options.json === true;
  const prefix = dryRun ? "[dry-run] " : "";

  const hasScopeFlag =
    options.reposOnly === true ||
    options.docsOnly === true ||
    options.skillsOnly === true;

  const runRepos = hasScopeFlag ? Boolean(options.reposOnly) : true;
  const runDocs = hasScopeFlag ? Boolean(options.docsOnly) : true;
  const runSkills = hasScopeFlag ? Boolean(options.skillsOnly) : true;

  const repoOutcomes = runRepos
    ? await syncReposPhase(rootDir, config, targetRepos, {
        dryRun,
        prefix,
        pull,
        quiet,
        concurrency: options.concurrency ?? resolveDefaultConcurrency(),
      })
    : [];

  const docsSummary = runDocs
    ? await syncDocsPhase(rootDir, config, dryRun, prefix, quiet)
    : { docsChanged: 0, gitignoreChanged: false };

  const skillsActions = runSkills
    ? await syncSkillsPhase(rootDir, config, dryRun, prune, prefix, quiet)
    : [];

  const hasErrors = repoOutcomes.some((r) => r.action === "failed");

  const summary = {
    hasErrors,
    skillsActions,
    docsChanged: docsSummary.docsChanged,
    gitignoreChanged: docsSummary.gitignoreChanged,
    repos: repoOutcomes,
  } satisfies SyncSummary;

  if (options.json === true) {
    console.log(JSON.stringify(summary, null, 2));
  }

  return summary;
};

export const registerSyncCommand = (program: Command) => {
  program
    .command("sync")
    .description(
      "Clone/fetch child repos, update .gitignore, regenerate agent docs, and sync/prune skills"
    )
    .option("--pull", "Also run git pull --ff-only on clean repositories")
    .option(
      "--no-prune",
      "Keep stale home-repo managed skill links/copies in targets instead of pruning them"
    )
    .option("--repos-only", "Only sync child repositories")
    .option("--docs-only", "Only update .gitignore and agent documentation")
    .option("--skills-only", "Only sync shared skills to configured targets")
    .option(
      "-a, --area <area>",
      "Limit repository sync to specific area(s) (repeatable; docs and skills still sync globally)",
      collectRepeatableOption,
      []
    )
    .option(
      "--dry-run",
      "Preview changes without modifying files or running git commands"
    )
    .option("--json", "Output sync summary as JSON")
    .option(
      "-c, --concurrency <number>",
      `Maximum concurrent git operations (1-${MAX_CONCURRENCY})`,
      parsePositiveIntOption("--concurrency", MAX_CONCURRENCY)
    )
    .action(async (opts: SyncOptions, command: Command) => {
      const summary = await runSync({
        ...opts,
        cwd: await resolveCommandCwd(command),
      });

      if (summary.hasErrors) {
        process.exitCode = 1;
      }
    });
};
