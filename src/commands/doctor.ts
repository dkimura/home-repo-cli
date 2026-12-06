import type { Dirent } from "node:fs";
import { lstat, readdir, stat } from "node:fs/promises";
import path from "node:path";

import type { Command } from "commander";

import type { HomeRepoConfig } from "../core/config.ts";
import { getRepoRelativePath, loadConfig } from "../core/config.ts";
import { planDocsChanges } from "../core/docs.ts";
import { getOriginUrl, isGitAvailable, isGitRepo } from "../core/git.ts";
import { syncGitignore } from "../core/gitignore.ts";
import { validateSkills } from "../core/skills.ts";
import {
  areGitUrlsEquivalent,
  CONFIG_FILENAME,
  findHomeRepoRoot,
  redactGitUrl,
  resolveSafePath,
  toPosixPath,
} from "../utils/paths.ts";

export type DoctorSeverity = "ok" | "warn" | "error";

export interface DoctorCheckResult {
  name: string;
  severity: DoctorSeverity;
  message: string;
}

export interface DoctorOptions {
  json?: boolean;
  cwd?: string;
}

export interface DoctorReport {
  checks: DoctorCheckResult[];
  hasErrors: boolean;
}

const findBrokenSymlinks = async (dirPath: string) => {
  let entries: Dirent[];

  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    const empty: string[] = [];

    return empty;
  }

  const checks = await Promise.all(
    entries.map(async (entry) => {
      const fullPath = path.join(dirPath, entry.name);

      try {
        const linkStat = await lstat(fullPath);

        if (!linkStat.isSymbolicLink()) {
          return null;
        }

        await stat(fullPath);

        return null;
      } catch {
        return entry.name;
      }
    })
  );

  return checks.filter((name): name is string => name !== null);
};

const checkMissingRepos = async (rootDir: string, config: HomeRepoConfig) => {
  const results = await Promise.all(
    config.repos.map(async (repo) => {
      const relPath = getRepoRelativePath(config, repo);
      const absPath = resolveSafePath(rootDir, relPath);
      const exists = await isGitRepo(absPath);

      return exists ? null : repo.name;
    })
  );

  const missing = results.filter((name): name is string => name !== null);

  return {
    message:
      missing.length === 0
        ? "All configured repositories are cloned"
        : `Not cloned yet: ${missing.join(", ")} (run "home-repo sync")`,
    name: "repos-cloned",
    severity: missing.length === 0 ? "ok" : "warn",
  } satisfies DoctorCheckResult;
};

const checkRepoOrigins = async (rootDir: string, config: HomeRepoConfig) => {
  const results = await Promise.all(
    config.repos.map(async (repo) => {
      const relPath = getRepoRelativePath(config, repo);
      const absPath = resolveSafePath(rootDir, relPath);

      if (!(await isGitRepo(absPath))) {
        return null;
      }

      const originUrl = await getOriginUrl(absPath);

      if (originUrl !== null && areGitUrlsEquivalent(originUrl, repo.url)) {
        return null;
      }

      return `${repo.name} (expected "${redactGitUrl(repo.url)}", got "${originUrl === null ? "none" : redactGitUrl(originUrl)}")`;
    })
  );

  const mismatches = results.filter((entry): entry is string => entry !== null);

  return {
    message:
      mismatches.length === 0
        ? "All cloned repository origins match home-repo.yaml"
        : `Origin mismatch: ${mismatches.join("; ")}`,
    name: "repo-origins",
    severity: mismatches.length === 0 ? "ok" : "warn",
  } satisfies DoctorCheckResult;
};

const checkReposDir = async (rootDir: string, config: HomeRepoConfig) => {
  const reposDirPath = resolveSafePath(rootDir, config.reposDir);

  const expectedTopLevel = new Set(
    config.repos.map((repo) => {
      const rel = getRepoRelativePath(config, repo);

      const underRepos = path.posix.relative(toPosixPath(config.reposDir), rel);

      return underRepos.split("/")[0] ?? repo.name;
    })
  );

  try {
    const entries = await readdir(reposDirPath, { withFileTypes: true });
    const unregistered: string[] = [];

    for (const entry of entries) {
      if (
        entry.isDirectory() &&
        !entry.name.startsWith(".") &&
        !expectedTopLevel.has(entry.name)
      ) {
        unregistered.push(entry.name);
      }
    }

    return {
      message:
        unregistered.length === 0
          ? `No unregistered directories in ${config.reposDir}/`
          : `Unregistered directories in ${config.reposDir}/: ${unregistered.join(", ")}`,
      name: "repos-dir",
      severity: unregistered.length === 0 ? "ok" : "warn",
    } satisfies DoctorCheckResult;
  } catch {
    return {
      message: `${config.reposDir}/ does not exist yet`,
      name: "repos-dir",
      severity: "ok",
    } satisfies DoctorCheckResult;
  }
};

const CLAUDE_LINK_CHECK = "claude-link";

const checkClaudeSymlink = async (rootDir: string, config: HomeRepoConfig) => {
  if (config.claude !== "symlink") {
    return null;
  }

  const claudePath = resolveSafePath(rootDir, "CLAUDE.md");

  try {
    const linkStat = await lstat(claudePath);

    if (!linkStat.isSymbolicLink()) {
      return {
        message: 'CLAUDE.md is not a symlink (run "home-repo docs generate")',
        name: CLAUDE_LINK_CHECK,
        severity: "warn",
      } satisfies DoctorCheckResult;
    }

    await stat(claudePath);

    return {
      message: "CLAUDE.md symlink is valid",
      name: CLAUDE_LINK_CHECK,
      severity: "ok",
    } satisfies DoctorCheckResult;
  } catch {
    return {
      message:
        'CLAUDE.md symlink is missing or broken (run "home-repo docs generate")',
      name: CLAUDE_LINK_CHECK,
      severity: "warn",
    } satisfies DoctorCheckResult;
  }
};

const checkSkillLinks = async (rootDir: string, config: HomeRepoConfig) => {
  const brokenByTarget = await Promise.all(
    config.skills.targets.map(async (targetRel) => {
      const targetDir = resolveSafePath(rootDir, targetRel);
      const broken = await findBrokenSymlinks(targetDir);

      return broken.map((name) => `${toPosixPath(targetRel)}/${name}`);
    })
  );

  const allBroken = brokenByTarget.flat();

  return {
    message:
      allBroken.length === 0
        ? "No broken symlinks in skill targets"
        : `Broken symlinks detected: ${allBroken.join(", ")} (run "home-repo skills sync --prune")`,
    name: "skill-links",
    severity: allBroken.length === 0 ? "ok" : "warn",
  } satisfies DoctorCheckResult;
};

const checkGitignoreHealth = async (
  rootDir: string,
  config: HomeRepoConfig
) => {
  try {
    const gitignoreCheck = await syncGitignore(rootDir, config, true);

    return {
      message: gitignoreCheck.changed
        ? `.gitignore managed block is out of date (run "home-repo sync")`
        : ".gitignore managed block is up to date",
      name: "gitignore",
      severity: gitignoreCheck.changed ? "warn" : "ok",
    } satisfies DoctorCheckResult;
  } catch (error) {
    return {
      message: error instanceof Error ? error.message : String(error),
      name: "gitignore",
      severity: "error",
    } satisfies DoctorCheckResult;
  }
};

const checkDocsHealth = async (rootDir: string, config: HomeRepoConfig) => {
  try {
    const docChanges = await planDocsChanges(rootDir, config);
    const pendingDocLabels: string[] = [];

    for (const change of docChanges) {
      if (change.action !== "unchanged") {
        pendingDocLabels.push(`${change.relativePath} (${change.action})`);
      }
    }

    return {
      message:
        pendingDocLabels.length === 0
          ? "Agent docs are up to date"
          : `Out of date: ${pendingDocLabels.join(", ")}`,
      name: "docs",
      severity: pendingDocLabels.length === 0 ? "ok" : "warn",
    } satisfies DoctorCheckResult;
  } catch (error) {
    return {
      message: error instanceof Error ? error.message : String(error),
      name: "docs",
      severity: "error",
    } satisfies DoctorCheckResult;
  }
};

const checkSkillsHealth = async (rootDir: string, config: HomeRepoConfig) => {
  const { issues: skillIssues, skills } = await validateSkills(rootDir, config);

  const skillIssueLabels = skillIssues.map(
    (issue) => `${issue.skill} (${issue.message})`
  );

  return {
    message:
      skillIssues.length === 0
        ? `All ${skills.length} skill(s) are valid`
        : `${skillIssues.length} skill issue(s): ${skillIssueLabels.join("; ")}`,
    name: "skills",
    severity: skillIssues.length === 0 ? "ok" : "error",
  } satisfies DoctorCheckResult;
};

export const collectDoctorReport = async (options: DoctorOptions) => {
  const checks: DoctorCheckResult[] = [];

  const [gitOk, rootDir] = await Promise.all([
    isGitAvailable(),
    findHomeRepoRoot(options.cwd),
  ]);

  checks.push({
    message: gitOk ? "git is available" : "git command not found in PATH",
    name: "git",
    severity: gitOk ? "ok" : "error",
  });

  if (rootDir === null) {
    checks.push({
      message: `${CONFIG_FILENAME} not found in current or parent directories`,
      name: "config",
      severity: "error",
    });

    return { checks, hasErrors: true } satisfies DoctorReport;
  }

  let config: HomeRepoConfig;

  try {
    config = await loadConfig(rootDir);

    checks.push({
      message: `${CONFIG_FILENAME} is valid (${config.repos.length} repo(s))`,
      name: "config",
      severity: "ok",
    });
  } catch (error) {
    checks.push({
      message: error instanceof Error ? error.message : String(error),
      name: "config",
      severity: "error",
    });

    return { checks, hasErrors: true } satisfies DoctorReport;
  }

  const [
    gitignoreCheck,
    docsCheck,
    missingReposCheck,
    repoOriginsCheck,
    reposDirCheck,
    skillsCheck,
    linksCheck,
    claudeLinkCheck,
  ] = await Promise.all([
    checkGitignoreHealth(rootDir, config),
    checkDocsHealth(rootDir, config),
    checkMissingRepos(rootDir, config),
    checkRepoOrigins(rootDir, config),
    checkReposDir(rootDir, config),
    checkSkillsHealth(rootDir, config),
    checkSkillLinks(rootDir, config),
    checkClaudeSymlink(rootDir, config),
  ]);

  checks.push(
    gitignoreCheck,
    docsCheck,
    missingReposCheck,
    repoOriginsCheck,
    reposDirCheck,
    skillsCheck,
    linksCheck
  );

  if (claudeLinkCheck !== null) {
    checks.push(claudeLinkCheck);
  }

  const hasErrors = checks.some((c) => c.severity === "error");

  return { checks, hasErrors } satisfies DoctorReport;
};

export const runDoctor = async (options: DoctorOptions) => {
  const report = await collectDoctorReport(options);

  if (options.json === true) {
    console.log(JSON.stringify(report, null, 2));

    return !report.hasErrors;
  }

  for (const check of report.checks) {
    console.log(`[${check.severity}] ${check.name}: ${check.message}`);
  }

  return !report.hasErrors;
};

export const registerDoctorCommand = (program: Command) => {
  program
    .command("doctor")
    .description("Check environment, config, docs, and skills health")
    .option("--json", "Output report as JSON")
    .action(async (opts: DoctorOptions) => {
      const ok = await runDoctor(opts);

      if (!ok) {
        process.exitCode = 1;
      }
    });
};
