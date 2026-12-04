import type { Command } from "commander";

import { loadConfig } from "../core/config.ts";
import { applyDocsChanges, planDocsChanges } from "../core/docs.ts";
import { CONFIG_FILENAME, findHomeRepoRoot } from "../utils/paths.ts";

export interface DocsGenerateOptions {
  check?: boolean;
  dryRun?: boolean;
  cwd?: string;
}

export const runDocsGenerate = async (options: DocsGenerateOptions) => {
  const rootDir = await findHomeRepoRoot(options.cwd);

  if (rootDir === null) {
    throw new Error(
      `Could not find ${CONFIG_FILENAME}. Run "home-repo init" first.`
    );
  }

  const config = await loadConfig(rootDir);
  const changes = await planDocsChanges(rootDir, config);
  const pending = changes.filter((c) => c.action !== "unchanged");

  if (options.check === true) {
    if (pending.length === 0) {
      console.log("Docs are up to date.");

      return true;
    }

    console.error("Docs are out of date:");

    for (const change of pending) {
      console.error(`  - ${change.relativePath} (${change.action})`);
    }

    return false;
  }

  await applyDocsChanges(changes, Boolean(options.dryRun));

  if (pending.length === 0) {
    console.log("Docs are already up to date.");

    return true;
  }

  const prefix = options.dryRun === true ? "[dry-run] " : "";

  for (const change of pending) {
    console.log(`${prefix}${change.relativePath} (${change.action})`);
  }

  return true;
};

export const registerDocsCommand = (program: Command) => {
  const docs = program
    .command("docs")
    .description("Manage generated agent documentation");

  docs
    .command("generate")
    .description(
      "Generate or update AGENTS.md, CLAUDE.md, and area pointer files"
    )
    .option(
      "--check",
      "Exit with non-zero status if generated docs are out of date"
    )
    .option("--dry-run", "Show planned changes without writing files")
    .action(async (opts: DocsGenerateOptions) => {
      const ok = await runDocsGenerate(opts);

      if (!ok) {
        process.exitCode = 1;
      }
    });
};
