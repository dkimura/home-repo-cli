import { lstat, readdir, realpath, rm } from "node:fs/promises";
import path from "node:path";

import type { Command } from "commander";

import type { HomeRepoConfig } from "../core/config.ts";
import {
  getRepoRelativePath,
  loadConfig,
  removeRepoFromConfigFile,
} from "../core/config.ts";
import { applyDocsChanges, planDocsChanges } from "../core/docs.ts";
import {
  checkLocalOnlyWork,
  getOriginUrl,
  getRepoStatus,
  listIgnoredFiles,
} from "../core/git.ts";
import {
  areGitUrlsEquivalent,
  CONFIG_FILENAME,
  findHomeRepoRoot,
  isInsideOrSameDir,
  normalizeRelativePosixPath,
  resolveSafePath,
} from "../utils/paths.ts";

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
  } catch {
    return false;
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
        return true;
      }

      const ancestorReal = await realpath(ancestorPath);

      return (
        isInsideOrSameDir(ancestorReal, rootReal) && ancestorReal !== rootReal
      );
    })
  );

  if (ancestorChecks.some((inside) => !inside)) {
    throw new Error(
      `Refusing to delete "${name}" (${relPath}): path resolves outside Home Repo boundary.`
    );
  }

  let targetStat: Awaited<ReturnType<typeof lstat>>;

  try {
    targetStat = await lstat(targetDir);
  } catch {
    return false;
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

  return true;
};

const formatSensitiveFilesPreview = (files: readonly string[]) => {
  const shown = files.slice(0, 3).join(", ");

  return files.length > 3 ? `${shown}, +${files.length - 3} more` : shown;
};

const collectDeleteBlockReasons = (
  expectedUrl: string,
  status: Awaited<ReturnType<typeof getRepoStatus>>,
  localWork: Awaited<ReturnType<typeof checkLocalOnlyWork>>,
  originUrl: string | null,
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

  if (originUrl !== null && !areGitUrlsEquivalent(originUrl, expectedUrl)) {
    reasons.push(
      `origin mismatch (expected "${expectedUrl}", got "${originUrl}")`
    );
  } else if (
    originUrl === null &&
    (status.error === undefined || status.error === "")
  ) {
    reasons.push("missing origin remote");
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
  relPath: string,
  targetDir: string
) => {
  let targetStat: Awaited<ReturnType<typeof lstat>>;

  try {
    targetStat = await lstat(targetDir);
  } catch {
    return;
  }

  if (!targetStat.isDirectory()) {
    throw new Error(
      `Refusing to delete "${name}" (${relPath}): path is not a git repository directory. Pass --force to delete anyway.`
    );
  }

  const [entries, status, localWork, originUrl, ignored] = await Promise.all([
    readdir(targetDir),
    getRepoStatus(targetDir),
    checkLocalOnlyWork(targetDir),
    getOriginUrl(targetDir),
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
    expectedUrl,
    status,
    localWork,
    originUrl,
    ignored
  );

  if (reasons.length > 0) {
    throw new Error(
      `Refusing to delete "${name}" (${relPath}): repository has ${reasons.join(" and ")}. Pass --force to delete anyway.`
    );
  }
};

export const runRemove = async (name: string, options: RemoveOptions) => {
  const rootDir = await findHomeRepoRoot(options.cwd);

  if (rootDir === null) {
    throw new Error(
      `Could not find ${CONFIG_FILENAME}. Run "home-repo init" first.`
    );
  }

  const config = await loadConfig(rootDir);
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
      await assertSafeToDelete(name, targetRepo.url, relPath, targetDir);
    }
  }

  const updatedConfig = await removeRepoFromConfigFile(rootDir, name);
  console.log(`Removed "${name}" from ${CONFIG_FILENAME}`);

  if (options.deleteFiles === true && hasDeleteTarget) {
    await rm(targetDir, { force: true, recursive: true });
    console.log(`  - deleted ${relPath}`);
  }

  const docChanges = await planDocsChanges(rootDir, updatedConfig);
  await applyDocsChanges(docChanges);

  for (const change of docChanges) {
    if (change.action !== "unchanged") {
      console.log(`  - ${change.relativePath} (${change.action})`);
    }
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
    .action(async (name: string, opts: RemoveOptions) => {
      await runRemove(name, opts);
    });
};
