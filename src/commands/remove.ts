import { lstat, readdir, realpath, rm } from "node:fs/promises";
import path from "node:path";

import type { Command } from "commander";

import type { HomeRepoConfig } from "../core/config.ts";
import {
  getRepoRelativePath,
  removeRepoFromConfigFile,
} from "../core/config.ts";
import { applyDocsChanges, planDocsChanges } from "../core/docs.ts";
import {
  checkLocalOnlyWork,
  getRepoStatus,
  listIgnoredFiles,
} from "../core/git.ts";
import { enoentErrorSchema } from "../utils/fs.ts";
import {
  CONFIG_FILENAME,
  isInsideOrSameDir,
  normalizeRelativePosixPath,
  resolveSafePath,
} from "../utils/paths.ts";
import {
  loadHomeRepoContext,
  resolveCommandCwd,
  verifyRepoOrigin,
} from "./shared.ts";

export interface RemoveOptions {
  deleteFiles?: boolean;
  force?: boolean;
  cwd?: string;
}

const SENSITIVE_LOCAL_FILENAMES = new Set([
  ".envrc",
  ".npmrc",
  ".netrc",
  "settings.local.json",
]);

const SAFE_ENV_FILENAMES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
]);

const isSensitiveLocalFile = (relFilePath: string) => {
  const segments = relFilePath.split("/");

  if (segments.includes("node_modules")) {
    return false;
  }

  const base = path.posix.basename(relFilePath);

  if (SENSITIVE_LOCAL_FILENAMES.has(base)) {
    return true;
  }

  if (base === ".env") {
    return true;
  }

  return base.startsWith(".env.") && !SAFE_ENV_FILENAMES.has(base);
};

const pathExistsLstat = async (targetPath: string) => {
  try {
    await lstat(targetPath);

    return true;
  } catch (error) {
    if (enoentErrorSchema.safeParse(error).success) {
      return false;
    }

    throw error;
  }
};

const assertNoOtherRepoSharesTarget = async (
  rootDir: string,
  config: HomeRepoConfig,
  removingName: string,
  relPath: string,
  targetReal: string
) => {
  const otherRepos = config.repos.filter((repo) => repo.name !== removingName);

  const collisions = await Promise.all(
    otherRepos.map(async (other) => {
      const otherRel = getRepoRelativePath(config, other);
      const otherDir = resolveSafePath(rootDir, otherRel);

      if (!(await pathExistsLstat(otherDir))) {
        return null;
      }

      try {
        const otherReal = await realpath(otherDir);

        if (
          isInsideOrSameDir(otherReal, targetReal) ||
          isInsideOrSameDir(targetReal, otherReal)
        ) {
          return other.name;
        }
      } catch {
        return null;
      }

      return null;
    })
  );

  const shared = collisions.filter((item): item is string => item !== null);

  if (shared.length > 0) {
    throw new Error(
      `Refusing to delete "${removingName}" (${relPath}): target overlaps another registered repository (${shared.join(", ")}).`
    );
  }
};

const assertWithinDeleteBoundary = async (
  rootDir: string,
  config: HomeRepoConfig,
  name: string,
  relPath: string,
  targetDir: string
) => {
  const rootReal = await realpath(rootDir);
  const reposDirPath = resolveSafePath(rootDir, config.reposDir);
  let reposReal: string | null = null;

  if (await pathExistsLstat(reposDirPath)) {
    const reposStat = await lstat(reposDirPath);

    if (reposStat.isSymbolicLink()) {
      throw new Error(
        `Refusing to delete "${name}" (${relPath}): reposDir is a symlink outside managed boundary.`
      );
    }

    reposReal = await realpath(reposDirPath);

    if (!isInsideOrSameDir(reposReal, rootReal) || reposReal === rootReal) {
      throw new Error(
        `Refusing to delete "${name}" (${relPath}): reposDir resolves outside Home Repo root.`
      );
    }
  }

  const normalizedRel = normalizeRelativePosixPath(relPath);
  const segments = normalizedRel.split("/");

  const ancestorPaths = segments
    .slice(0, -1)
    .map((_, index) => path.join(rootDir, ...segments.slice(0, index + 1)));

  const ancestorChecks = await Promise.all(
    ancestorPaths.map(async (ancestorPath) => {
      if (!(await pathExistsLstat(ancestorPath))) {
        return { ok: true };
      }

      const ancestorStat = await lstat(ancestorPath);

      if (ancestorStat.isSymbolicLink()) {
        return { ok: false, symlink: true };
      }

      const ancestorReal = await realpath(ancestorPath);

      const inside =
        isInsideOrSameDir(ancestorReal, rootReal) && ancestorReal !== rootReal;

      return { ok: inside, symlink: false };
    })
  );

  if (ancestorChecks.some((check) => !check.ok)) {
    throw new Error(
      `Refusing to delete "${name}" (${relPath}): path traverses a symlink or resolves outside Home Repo boundary.`
    );
  }

  let targetStat: Awaited<ReturnType<typeof lstat>>;

  try {
    targetStat = await lstat(targetDir);
  } catch (error) {
    if (enoentErrorSchema.safeParse(error).success) {
      return false;
    }

    throw error;
  }

  if (targetStat.isSymbolicLink()) {
    throw new Error(
      `Refusing to delete "${name}" (${relPath}): path is a symlink. Remove the symlink manually.`
    );
  }

  const targetReal = await realpath(targetDir);

  if (!isInsideOrSameDir(targetReal, rootReal) || targetReal === rootReal) {
    throw new Error(
      `Refusing to delete "${name}" (${relPath}): path resolves outside Home Repo boundary.`
    );
  }

  if (
    reposReal !== null &&
    (!isInsideOrSameDir(targetReal, reposReal) || targetReal === reposReal)
  ) {
    throw new Error(
      `Refusing to delete "${name}" (${relPath}): path resolves outside ${config.reposDir}/.`
    );
  }

  await assertNoOtherRepoSharesTarget(
    rootDir,
    config,
    name,
    relPath,
    targetReal
  );

  return true;
};

const formatSensitiveFilesPreview = (files: readonly string[]) => {
  const shown = files.slice(0, 3).join(", ");

  return files.length > 3 ? `${shown}, +${files.length - 3} more` : shown;
};

const collectDeleteBlockReasons = (
  status: Awaited<ReturnType<typeof getRepoStatus>>,
  localWork: Awaited<ReturnType<typeof checkLocalOnlyWork>>,
  originCheck: Awaited<ReturnType<typeof verifyRepoOrigin>>,
  ignored: Awaited<ReturnType<typeof listIgnoredFiles>>
) => {
  const reasons: string[] = [];

  if (status.error !== undefined && status.error !== "") {
    reasons.push("corrupted or unreadable git repository");
  }

  if (localWork.error !== undefined && localWork.error !== "") {
    reasons.push("unverifiable git state");
  }

  if (ignored.error !== undefined && ignored.error !== "") {
    reasons.push("unverifiable ignored files");
  }

  if (!originCheck.ok) {
    if (originCheck.actualUrl !== null) {
      reasons.push(originCheck.detail);
    } else if (status.error === undefined || status.error === "") {
      reasons.push("missing origin remote");
    }
  }

  if (status.dirty) {
    reasons.push("uncommitted changes");
  }

  if (status.ahead > 0 || localWork.hasUnpushedCommits) {
    reasons.push("unpushed local commits");
  }

  if (localWork.hasStash) {
    reasons.push("stashed changes");
  }

  const sensitiveIgnored = ignored.files.filter((file) =>
    isSensitiveLocalFile(file)
  );

  if (sensitiveIgnored.length > 0) {
    reasons.push(
      `ignored local secret/config files (${formatSensitiveFilesPreview(sensitiveIgnored)})`
    );
  }

  return reasons;
};

const assertSafeToDelete = async (
  name: string,
  expectedUrl: string,
  rootDir: string,
  relPath: string,
  targetDir: string
) => {
  let targetStat: Awaited<ReturnType<typeof lstat>>;

  try {
    targetStat = await lstat(targetDir);
  } catch (error) {
    if (enoentErrorSchema.safeParse(error).success) {
      return;
    }

    throw error;
  }

  if (!targetStat.isDirectory()) {
    throw new Error(
      `Refusing to delete "${name}" (${relPath}): path is not a git repository directory. Pass --force to delete anyway.`
    );
  }

  const [entries, status, localWork, originCheck, ignored] = await Promise.all([
    readdir(targetDir),
    getRepoStatus(targetDir),
    checkLocalOnlyWork(targetDir),
    verifyRepoOrigin(targetDir, expectedUrl, rootDir),
    listIgnoredFiles(targetDir),
  ]);

  if (!status.exists) {
    if (entries.length > 0) {
      throw new Error(
        `Refusing to delete "${name}" (${relPath}): directory is not a git repository and is not empty. Pass --force to delete anyway.`
      );
    }

    return;
  }

  const reasons = collectDeleteBlockReasons(
    status,
    localWork,
    originCheck,
    ignored
  );

  if (reasons.length > 0) {
    throw new Error(
      `Refusing to delete "${name}" (${relPath}): repository has ${reasons.join(" and ")}. Pass --force to delete anyway.`
    );
  }
};

export const runRemove = async (name: string, options: RemoveOptions) => {
  const { config, rootDir } = await loadHomeRepoContext(options.cwd);
  const targetRepo = config.repos.find((r) => r.name === name);

  if (targetRepo === undefined) {
    throw new Error(`Repository "${name}" not found in ${CONFIG_FILENAME}.`);
  }

  const relPath = getRepoRelativePath(config, targetRepo);
  const targetDir = resolveSafePath(rootDir, relPath);
  let hasDeleteTarget = false;

  if (options.deleteFiles === true) {
    hasDeleteTarget = await assertWithinDeleteBoundary(
      rootDir,
      config,
      name,
      relPath,
      targetDir
    );

    if (hasDeleteTarget && options.force !== true) {
      await assertSafeToDelete(
        name,
        targetRepo.url,
        rootDir,
        relPath,
        targetDir
      );
    }
  }

  const candidateAfterRemove: HomeRepoConfig = {
    ...config,
    repos: config.repos.filter((r) => r.name !== name),
  };

  const docChanges = await planDocsChanges(rootDir, candidateAfterRemove);

  await removeRepoFromConfigFile(rootDir, name);
  console.log(`Removed "${name}" from ${CONFIG_FILENAME}`);

  await applyDocsChanges(docChanges);

  for (const change of docChanges) {
    if (change.action !== "unchanged") {
      console.log(`  - ${change.relativePath} (${change.action})`);
    }
  }

  if (options.deleteFiles === true && hasDeleteTarget) {
    await rm(targetDir, { force: true, recursive: true });
    console.log(`  - deleted ${relPath}`);
  }
};

export const registerRemoveCommand = (program: Command) => {
  program
    .command("remove <name>")
    .alias("rm")
    .description("Remove a child repository from home-repo.yaml")
    .option(
      "--delete-files",
      "Also delete the local cloned repository directory"
    )
    .option(
      "-f, --force",
      "Force deletion even when the repository has uncommitted changes, unpushed commits, or stashes"
    )
    .action(async (name: string, opts: RemoveOptions, command: Command) => {
      await runRemove(name, { ...opts, cwd: await resolveCommandCwd(command) });
    });
};
