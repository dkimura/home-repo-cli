import type { Command } from "commander";

import type { HomeRepoConfig, RepoEntry } from "../core/config.ts";
import {
  getRepoRelativePath,
  resolveDefaultConcurrency,
} from "../core/config.ts";
import { planDocsChanges } from "../core/docs.ts";
import type { UnpushedCommitsCheck } from "../core/git.ts";
import {
  checkUnpushedCommits,
  fetchRepo,
  getRepoStatus,
  isGitRepo,
} from "../core/git.ts";
import { mapWithConcurrency } from "../utils/concurrency.ts";
import { resolveSafePath } from "../utils/paths.ts";
import {
  collectRepeatableOption,
  filterReposByArea,
  loadHomeRepoContext,
  resolveCommandCwd,
  verifyRepoOrigin,
} from "./shared.ts";

export type PreflightSeverity = "ok" | "warn" | "error";

export interface PreflightCheck {
  target: string;
  severity: PreflightSeverity;
  reasons: string[];
}

export interface PreflightOptions {
  fetch: boolean;
  strict?: boolean;
  area?: string[];
  json?: boolean;
  cwd?: string;
}

export interface PreflightReport {
  rootDir: string;
  ok: boolean;
  strict: boolean;
  fetched: boolean;
  checks: PreflightCheck[];
}

const collectRepoStatusFindings = (
  repo: RepoEntry,
  status: Awaited<ReturnType<typeof getRepoStatus>>,
  unpushed: UnpushedCommitsCheck
) => {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (status.error !== undefined && status.error !== "") {
    errors.push(`git status error: ${status.error}`);
  }

  if (unpushed.error !== undefined && unpushed.error !== "") {
    errors.push(`git unpushed check error: ${unpushed.error}`);
  }

  if (status.dirty) {
    errors.push("working tree is dirty");
  }

  if (status.behind > 0) {
    errors.push(`behind remote by ${status.behind} commit(s)`);
  }

  if (
    repo.branch !== undefined &&
    repo.branch !== "" &&
    status.branch !== repo.branch
  ) {
    errors.push(
      `branch mismatch (expected "${repo.branch}", got "${status.branch ?? "detached"}")`
    );
  }

  if (status.ahead > 0 || unpushed.hasUnpushedCommits) {
    warnings.push(
      status.ahead > 0
        ? `ahead of remote by ${status.ahead} commit(s)`
        : "has unpushed local commits"
    );
  }

  if (status.upstream === undefined || status.upstream === "") {
    warnings.push("no upstream tracking branch");
  } else if (status.upstreamGone === true) {
    warnings.push(`upstream tracking branch "${status.upstream}" is gone`);
  } else if (!status.upstream.startsWith("origin/")) {
    warnings.push(
      `upstream tracking branch "${status.upstream}" is not on origin`
    );
  }

  return { errors, warnings };
};

const checkSingleRepo = async (
  rootDir: string,
  config: HomeRepoConfig,
  repo: RepoEntry,
  shouldFetch: boolean
) => {
  const relPath = getRepoRelativePath(config, repo);
  const absPath = resolveSafePath(rootDir, relPath);

  if (!(await isGitRepo(absPath))) {
    return {
      reasons: ["not cloned"],
      severity: "warn",
      target: repo.name,
    } satisfies PreflightCheck;
  }

  const preErrors: string[] = [];
  const originCheck = await verifyRepoOrigin(absPath, repo.url, rootDir);

  if (!originCheck.ok) {
    preErrors.push(originCheck.detail);
  }

  if (shouldFetch && originCheck.ok) {
    try {
      await fetchRepo(absPath);
    } catch (error) {
      preErrors.push(
        `fetch failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  const [status, unpushed] = await Promise.all([
    getRepoStatus(absPath),
    checkUnpushedCommits(absPath),
  ]);

  const findings = collectRepoStatusFindings(repo, status, unpushed);
  const errors = [...preErrors, ...findings.errors];
  const { warnings } = findings;

  if (errors.length > 0) {
    return {
      reasons: [...errors, ...warnings],
      severity: "error",
      target: repo.name,
    } satisfies PreflightCheck;
  }

  if (warnings.length > 0) {
    return {
      reasons: warnings,
      severity: "warn",
      target: repo.name,
    } satisfies PreflightCheck;
  }

  return {
    reasons: ["clean and up to date"],
    severity: "ok",
    target: repo.name,
  } satisfies PreflightCheck;
};

const checkDocsPreflight = async (rootDir: string, config: HomeRepoConfig) => {
  try {
    const docChanges = await planDocsChanges(rootDir, config);
    const pending: string[] = [];

    for (const change of docChanges) {
      if (change.action !== "unchanged") {
        pending.push(`${change.relativePath} (${change.action})`);
      }
    }

    if (pending.length > 0) {
      return {
        reasons: [`docs out of date: ${pending.join(", ")}`],
        severity: "error",
        target: "docs",
      } satisfies PreflightCheck;
    }

    return {
      reasons: ["docs are up to date"],
      severity: "ok",
      target: "docs",
    } satisfies PreflightCheck;
  } catch (error) {
    return {
      reasons: [error instanceof Error ? error.message : String(error)],
      severity: "error",
      target: "docs",
    } satisfies PreflightCheck;
  }
};

export const collectPreflightReport = async (options: PreflightOptions) => {
  const { config, rootDir } = await loadHomeRepoContext(options.cwd);
  const targetRepos = filterReposByArea(config, options.area);

  const [repoChecks, docsCheck] = await Promise.all([
    mapWithConcurrency(
      targetRepos,
      resolveDefaultConcurrency(),
      async (repo) =>
        await checkSingleRepo(rootDir, config, repo, options.fetch)
    ),
    checkDocsPreflight(rootDir, config),
  ]);

  const checks = [...repoChecks, docsCheck];
  const strict = options.strict === true;
  const hasErrors = checks.some((c) => c.severity === "error");
  const hasWarnings = checks.some((c) => c.severity === "warn");
  const ok = strict ? !hasErrors && !hasWarnings : !hasErrors;

  return {
    checks,
    ok,
    rootDir,
    strict,
    fetched: options.fetch,
  } satisfies PreflightReport;
};

export const runPreflight = async (options: PreflightOptions) => {
  const report = await collectPreflightReport(options);

  if (options.json === true) {
    console.log(JSON.stringify(report, null, 2));

    return report.ok;
  }

  for (const check of report.checks) {
    console.log(
      `[${check.severity}] ${check.target}: ${check.reasons.join("; ")}`
    );
  }

  return report.ok;
};

export const registerPreflightCommand = (program: Command) => {
  program
    .command("preflight")
    .description(
      "Verify child repositories (clean, up to date, expected branch) and docs before cross-repo work"
    )
    .option("--no-fetch", "Skip git fetch before checking remote sync status")
    .option(
      "--strict",
      "Treat warnings (ahead, no upstream, uncloned) as errors"
    )
    .option(
      "-a, --area <area>",
      "Filter git checks to specific area(s) (repeatable)",
      collectRepeatableOption,
      []
    )
    .option("--json", "Output preflight report as JSON")
    .action(async (opts: PreflightOptions, command: Command) => {
      const ok = await runPreflight({
        ...opts,
        cwd: await resolveCommandCwd(command),
      });

      if (!ok) {
        process.exitCode = 1;
      }
    });
};
