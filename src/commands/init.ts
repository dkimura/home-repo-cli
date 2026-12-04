import { access, mkdir } from "node:fs/promises";
import path from "node:path";

import type { Command } from "commander";

import { createDefaultConfig, saveConfig } from "../core/config.ts";
import { applyDocsChanges, planDocsChanges } from "../core/docs.ts";
import { syncGitignore } from "../core/gitignore.ts";
import { CONFIG_FILENAME, resolveSafePath } from "../utils/paths.ts";

export interface InitOptions {
  claude: boolean;
  force?: boolean;
  cwd?: string;
}

export const runInit = async (options: InitOptions) => {
  const rootDir = path.resolve(options.cwd ?? process.cwd());
  const configPath = path.join(rootDir, CONFIG_FILENAME);

  let configExists = false;

  try {
    await access(configPath);
    configExists = true;
  } catch {
    configExists = false;
  }

  if (configExists && options.force !== true) {
    throw new Error(
      `${CONFIG_FILENAME} already exists in ${rootDir}. Use --force to overwrite.`
    );
  }

  const config = createDefaultConfig({ enableClaude: options.claude });
  const skillsDir = resolveSafePath(rootDir, config.skills.source);

  await Promise.all([
    saveConfig(rootDir, config),
    mkdir(skillsDir, { recursive: true }),
  ]);

  const [gitignoreResult, docChanges] = await Promise.all([
    syncGitignore(rootDir, config),
    planDocsChanges(rootDir, config),
  ]);

  await applyDocsChanges(docChanges);

  console.log(`Initialized Home Repo in ${rootDir}`);
  console.log(`  - ${CONFIG_FILENAME}`);

  if (gitignoreResult.changed) {
    console.log(
      `  - .gitignore (${gitignoreResult.created ? "created" : "updated"})`
    );
  }

  for (const change of docChanges) {
    if (change.action !== "unchanged") {
      console.log(`  - ${change.relativePath} (${change.action})`);
    }
  }

  console.log(`  - ${config.skills.source}/`);
};

export const registerInitCommand = (program: Command) => {
  program
    .command("init")
    .description("Initialize the current directory as a Home Repo")
    .option("--no-claude", "Disable CLAUDE.md generation")
    .option("-f, --force", "Overwrite existing home-repo.yaml")
    .action(async (opts: { claude: boolean; force?: boolean }) => {
      await runInit(opts);
    });
};
