import type { Command } from "commander";

import { loadConfig } from "../core/config.ts";
import { applyDocsChanges, planDocsChanges } from "../core/docs.ts";
import { CONFIG_FILENAME, findHomeRepoRoot } from "../utils/paths.ts";

export interface DocsGenerateOptions {
  check?: boolean;
  dryRun?: boolean;
  json?: boolean;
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
    const ok = pending.length === 0;

    if (options.json === true) {
      console.log(
        JSON.stringify(
          {
            ok,
            changes: pending.map((c) => ({
              action: c.action,
              relativePath: c.relativePath,
            })),
            check: true,
          },
          null,
          2
        )
      );

      return ok;
    }

    if (ok) {
      console.log("Docs are up to date.");

      return true;
    }

    console.error("Docs are out of date:");

    for (const change of pending) {
      console.error(`  - ${change.relativePath} (${change.action})`);
    }

    return false;
  }

  const dryRun = Boolean(options.dryRun);
  await applyDocsChanges(changes, dryRun);

  if (options.json === true) {
    console.log(
      JSON.stringify(
        {
          dryRun,
          changes: pending.map((c) => ({
            action: c.action,
            relativePath: c.relativePath,
          })),
          ok: true,
        },
        null,
        2
      )
    );

    return true;
  }

  if (pending.length === 0) {
    console.log("Docs are already up to date.");

    return true;
  }

  const prefix = dryRun ? "[dry-run] " : "";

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
    .option("--json", "Output result as JSON")
    .action(async (opts: DocsGenerateOptions) => {
      const ok = await runDocsGenerate(opts);

      if (!ok) {
        process.exitCode = 1;
      }
    });
};
