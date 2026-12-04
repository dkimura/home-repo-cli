import { rm } from "node:fs/promises";

import type { Command } from "commander";

import { getRepoRelativePath, loadConfig, saveConfig } from "../core/config.ts";
import { applyDocsChanges, planDocsChanges } from "../core/docs.ts";
import {
  CONFIG_FILENAME,
  findHomeRepoRoot,
  resolveSafePath,
} from "../utils/paths.ts";

export interface RemoveOptions {
  deleteFiles?: boolean;
  cwd?: string;
}

export const runRemove = async (name: string, options: RemoveOptions) => {
  const rootDir = await findHomeRepoRoot(options.cwd);

  if (rootDir === null) {
    throw new Error(
      `Could not find ${CONFIG_FILENAME}. Run "home-repo init" first.`
    );
  }

  const config = await loadConfig(rootDir);
  const index = config.repos.findIndex((r) => r.name === name);

  if (index === -1) {
    throw new Error(`Repository "${name}" not found in ${CONFIG_FILENAME}.`);
  }

  const [removed] = config.repos.splice(index, 1);
  await saveConfig(rootDir, config);
  console.log(`Removed "${name}" from ${CONFIG_FILENAME}`);

  if (options.deleteFiles === true && removed !== undefined) {
    const relPath = getRepoRelativePath(config, removed);
    const targetDir = resolveSafePath(rootDir, relPath);
    await rm(targetDir, { force: true, recursive: true });
    console.log(`  - deleted ${relPath}`);
  }

  const docChanges = await planDocsChanges(rootDir, config);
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
    .action(async (name: string, opts: RemoveOptions) => {
      await runRemove(name, opts);
    });
};
