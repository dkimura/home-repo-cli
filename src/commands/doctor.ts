import type { Dirent } from "node:fs";
import { lstat, readdir, readlink, stat } from "node:fs/promises";
import path from "node:path";

import type { Command } from "commander";

import type { HomeRepoConfig } from "../core/config.ts";
import {
  DEFAULT_PRIMARY_AGENT_DOC,
  getRepoRelativePath,
  loadConfig,
  resolveDefaultConcurrency,
} from "../core/config.ts";
import { planDocsChanges } from "../core/docs.ts";
import { isGitAvailable, isGitRepo } from "../core/git.ts";
import { syncGitignore } from "../core/gitignore.ts";
import { listSkillsWithStatus, validateSkills } from "../core/skills.ts";
import { mapWithConcurrency } from "../utils/concurrency.ts";
import { enoentErrorSchema } from "../utils/fs.ts";
import {
  CONFIG_FILENAME,
  findHomeRepoRoot,
  resolveSafePath,
  toPosixPath,
} from "../utils/paths.ts";
import {
  assertExistingDirectory,
  resolveCommandCwd,
  safeRealpath,
  verifyRepoOrigin,
} from "./shared.ts";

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
  } catch (error) {
    if (enoentErrorSchema.safeParse(error).success) {
      const empty: string[] = [];

      return empty;
    }

    throw error;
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

const checkReposHealth = async (rootDir: string, config: HomeRepoConfig) => {
  const inspected = await mapWithConcurrency(
    config.repos,
    resolveDefaultConcurrency(),
    async (repo) => {
      const relPath = getRepoRelativePath(config, repo);
      const absPath = resolveSafePath(rootDir, relPath);

      if (!(await isGitRepo(absPath))) {
        return { kind: "missing" as const, name: repo.name };
      }

      const originCheck = await verifyRepoOrigin(absPath, repo.url, rootDir);

      if (originCheck.ok) {
        return { kind: "ok" as const, name: repo.name };
      }

      return {
        detail: `${repo.name} (${originCheck.detail})`,
        kind: "mismatch" as const,
        name: repo.name,
      };
    }
  );

  const missing: string[] = [];
  const mismatches: string[] = [];

  for (const item of inspected) {
    if (item.kind === "missing") {
      missing.push(item.name);
    } else if (item.kind === "mismatch") {
      mismatches.push(item.detail);
    }
  }

  const missingReposCheck = {
    message:
      missing.length === 0
        ? "All configured repositories are cloned"
        : `Not cloned yet: ${missing.join(", ")} (run "home-repo sync")`,
    name: "repos-cloned",
    severity: missing.length === 0 ? "ok" : "warn",
  } satisfies DoctorCheckResult;

  const repoOriginsCheck = {
    message:
      mismatches.length === 0
        ? "All cloned repository origins match home-repo.yaml"
        : `Origin mismatch: ${mismatches.join("; ")}`,
    name: "repo-origins",
    severity: mismatches.length === 0 ? "ok" : "warn",
  } satisfies DoctorCheckResult;

  return { missingReposCheck, repoOriginsCheck };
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

    const linkTarget = await readlink(claudePath);
    const resolvedTarget = path.resolve(rootDir, linkTarget);
    const expectedTarget = path.resolve(rootDir, DEFAULT_PRIMARY_AGENT_DOC);

    if (resolvedTarget !== expectedTarget) {
      return {
        message: `CLAUDE.md symlink points to "${linkTarget}" instead of "${DEFAULT_PRIMARY_AGENT_DOC}" (run "home-repo docs generate")`,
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
  try {
    const [brokenByTarget, skillStatuses] = await Promise.all([
      Promise.all(
        config.skills.targets.map(async (targetRel) => {
          const targetDir = resolveSafePath(rootDir, targetRel);
          const broken = await findBrokenSymlinks(targetDir);

          return broken.map((name) => `${toPosixPath(targetRel)}/${name}`);
        })
      ),
      listSkillsWithStatus(rootDir, config),
    ]);

    const allBroken = brokenByTarget.flat();
    const unsynced: string[] = [];

    for (const skill of skillStatuses) {
      if (!skill.valid) {
        continue;
      }

      for (const target of skill.targets) {
        if (target.state !== "synced") {
          unsynced.push(
            `${skill.dirName} -> ${target.target} (${target.state})`
          );
        }
      }
    }

    const issues: string[] = [];

    if (allBroken.length > 0) {
      issues.push(`broken symlinks: ${allBroken.join(", ")}`);
    }

    if (unsynced.length > 0) {
      issues.push(`unsynced skill targets: ${unsynced.join(", ")}`);
    }

    return {
      message:
        issues.length === 0
          ? "All skill targets are synced and healthy"
          : `${issues.join("; ")} (run "home-repo skills sync --prune")`,
      name: "skill-links",
      severity: issues.length === 0 ? "ok" : "warn",
    } satisfies DoctorCheckResult;
  } catch (error) {
    return {
      message: error instanceof Error ? error.message : String(error),
      name: "skill-links",
      severity: "error",
    } satisfies DoctorCheckResult;
  }
};

const checkGitignoreHealth = async (
  rootDir: string,
  config: HomeRepoConfig
) => {
  try {
    const gitignoreCheck = await syncGitignore(rootDir, config, true);

    return {
      message: gitignoreCheck.changed
        ? `.gitignore managed block is out of date (run "home-repo sync --docs-only")`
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
  try {
    const { issues: skillIssues, skills } = await validateSkills(
      rootDir,
      config
    );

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
  } catch (error) {
    return {
      message: error instanceof Error ? error.message : String(error),
      name: "skills",
      severity: "error",
    } satisfies DoctorCheckResult;
  }
};

export const collectDoctorReport = async (options: DoctorOptions) => {
  const startDir =
    options.cwd === undefined
      ? await safeRealpath(process.cwd())
      : await assertExistingDirectory(options.cwd);

  const checks: DoctorCheckResult[] = [];

  const [gitOk, rootDir] = await Promise.all([
    isGitAvailable(),
    findHomeRepoRoot(startDir),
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
    reposHealth,
    reposDirCheck,
    skillsCheck,
    linksCheck,
    claudeLinkCheck,
  ] = await Promise.all([
    checkGitignoreHealth(rootDir, config),
    checkDocsHealth(rootDir, config),
    checkReposHealth(rootDir, config),
    checkReposDir(rootDir, config),
    checkSkillsHealth(rootDir, config),
    checkSkillLinks(rootDir, config),
    checkClaudeSymlink(rootDir, config),
  ]);

  checks.push(
    gitignoreCheck,
    docsCheck,
    reposHealth.missingReposCheck,
    reposHealth.repoOriginsCheck,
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
    .action(async (opts: DoctorOptions, command: Command) => {
      const ok = await runDoctor({
        ...opts,
        cwd: await resolveCommandCwd(command),
      });

      if (!ok) {
        process.exitCode = 1;
      }
    });
};
