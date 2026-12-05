import { lstat, readdir, rm } from "node:fs/promises";

import type { Command } from "commander";

import {
  getRepoRelativePath,
  loadConfig,
  removeRepoFromConfigFile,
} from "../core/config.ts";
import { applyDocsChanges, planDocsChanges } from "../core/docs.ts";
import { checkLocalOnlyWork, getRepoStatus } from "../core/git.ts";
import {
  CONFIG_FILENAME,
  findHomeRepoRoot,
  resolveSafePath,
} from "../utils/paths.ts";

export interface RemoveOptions {
  deleteFiles?: boolean;
  force?: boolean;
  cwd?: string;
}

const assertSafeToDelete = async (
  name: string,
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

  const [entries, status, localWork] = await Promise.all([
    readdir(targetDir),
    getRepoStatus(targetDir),
    checkLocalOnlyWork(targetDir),
  ]);

  if (!status.exists) {
    if (entries.length > 0) {
      throw new Error(
        `Refusing to delete "${name}" (${relPath}): directory is not a git repository and is not empty. Pass --force to delete anyway.`
      );
    }

    return;
  }

  const reasons: string[] = [];

  if (status.error !== undefined && status.error !== "") {
    reasons.push("corrupted or unreadable git repository");
  }

  if (localWork.error !== undefined && localWork.error !== "") {
    reasons.push("unverifiable git state");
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

  if (options.deleteFiles === true && options.force !== true) {
    await assertSafeToDelete(name, relPath, targetDir);
  }

  const updatedConfig = await removeRepoFromConfigFile(rootDir, name);
  console.log(`Removed "${name}" from ${CONFIG_FILENAME}`);

  if (options.deleteFiles === true) {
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
