import { access, mkdir } from "node:fs/promises";
import path from "node:path";

import type { Command } from "commander";

import {
  createDefaultConfig,
  DEFAULT_SKILLS_SOURCE_DIR,
  writeInitialConfig,
} from "../core/config.ts";
import { applyDocsChanges, planDocsChanges } from "../core/docs.ts";
import { syncGitignore } from "../core/gitignore.ts";
import { CONFIG_FILENAME, resolveSafePath } from "../utils/paths.ts";
import {
  assertExistingDirectory,
  resolveCommandCwd,
  safeRealpath,
} from "./shared.ts";

export interface InitOptions {
  claude: boolean;
  force?: boolean;
  cwd?: string;
}

const applyInitialRepoFiles = async (
  rootDir: string,
  enableClaude: boolean,
  docChanges: Awaited<ReturnType<typeof planDocsChanges>>
) => {
  const config = await writeInitialConfig(rootDir, { enableClaude });
  const skillsDir = resolveSafePath(rootDir, DEFAULT_SKILLS_SOURCE_DIR);

  const [, gitignoreResult] = await Promise.all([
    mkdir(skillsDir, { recursive: true }),
    syncGitignore(rootDir, config),
  ]);

  await applyDocsChanges(docChanges);

  return gitignoreResult;
};

export const runInit = async (options: InitOptions) => {
  const rootDir =
    options.cwd === undefined
      ? await safeRealpath(process.cwd())
      : await assertExistingDirectory(options.cwd);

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

  const candidateConfig = createDefaultConfig({
    enableClaude: options.claude,
  });

  const [, docChanges] = await Promise.all([
    syncGitignore(rootDir, candidateConfig, true),
    planDocsChanges(rootDir, candidateConfig),
  ]);

  const gitignoreResult = await applyInitialRepoFiles(
    rootDir,
    options.claude,
    docChanges
  );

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

  console.log(`  - ${DEFAULT_SKILLS_SOURCE_DIR}/`);
};

export const registerInitCommand = (program: Command) => {
  program
    .command("init")
    .description("Initialize the current directory as a Home Repo")
    .option("--no-claude", "Disable CLAUDE.md generation")
    .option("-f, --force", "Overwrite existing home-repo.yaml")
    .action(
      async (opts: { claude: boolean; force?: boolean }, command: Command) => {
        await runInit({ ...opts, cwd: await resolveCommandCwd(command) });
      }
    );
};
