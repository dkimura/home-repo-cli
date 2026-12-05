import type { Command } from "commander";

import { loadConfig } from "../core/config.ts";
import {
  listSkillsWithStatus,
  syncSkills,
  validateSkills,
} from "../core/skills.ts";
import { CONFIG_FILENAME, findHomeRepoRoot } from "../utils/paths.ts";

export interface SkillsListOptions {
  json?: boolean;
  cwd?: string;
}

export interface SkillsSyncOptions {
  dryRun?: boolean;
  prune?: boolean;
  json?: boolean;
  cwd?: string;
}

export interface SkillsValidateOptions {
  json?: boolean;
  cwd?: string;
}

export const runSkillsList = async (options: SkillsListOptions) => {
  const rootDir = await findHomeRepoRoot(options.cwd);

  if (rootDir === null) {
    throw new Error(
      `Could not find ${CONFIG_FILENAME}. Run "home-repo init" first.`
    );
  }

  const config = await loadConfig(rootDir);
  const items = await listSkillsWithStatus(rootDir, config);

  if (options.json === true) {
    console.log(JSON.stringify(items, null, 2));

    return;
  }

  if (items.length === 0) {
    console.log(`No skills found in ${config.skills.source}/.`);

    return;
  }

  for (const item of items) {
    const targetStates = item.targets
      .map((t) => `${t.target}:${t.state}`)
      .join(", ");

    const validity = item.valid
      ? "valid"
      : `invalid (${item.errors.join("; ")})`;

    console.log(`- ${item.name} [${validity}] -> ${targetStates}`);
  }
};

export const runSkillsSync = async (options: SkillsSyncOptions) => {
  const rootDir = await findHomeRepoRoot(options.cwd);

  if (rootDir === null) {
    throw new Error(
      `Could not find ${CONFIG_FILENAME}. Run "home-repo init" first.`
    );
  }

  const config = await loadConfig(rootDir);

  const actions = await syncSkills(rootDir, config, {
    dryRun: options.dryRun,
    prune: options.prune,
  });

  const changed = actions.filter((a) => a.action !== "unchanged");

  if (options.json === true) {
    console.log(
      JSON.stringify(
        {
          actions,
          dryRun: Boolean(options.dryRun),
        },
        null,
        2
      )
    );

    return;
  }

  if (changed.length === 0) {
    console.log("Skills are already synced.");

    return;
  }

  const prefix = options.dryRun === true ? "[dry-run] " : "";

  for (const act of changed) {
    const detail =
      act.detail !== undefined && act.detail !== "" ? ` (${act.detail})` : "";

    console.log(
      `${prefix}[${act.action}] ${act.skill} -> ${act.target}${detail}`
    );
  }
};

export const runSkillsValidate = async (options: SkillsValidateOptions) => {
  const rootDir = await findHomeRepoRoot(options.cwd);

  if (rootDir === null) {
    throw new Error(
      `Could not find ${CONFIG_FILENAME}. Run "home-repo init" first.`
    );
  }

  const config = await loadConfig(rootDir);
  const { issues, skills } = await validateSkills(rootDir, config);
  const ok = issues.length === 0;

  if (options.json === true) {
    console.log(
      JSON.stringify(
        {
          issues,
          ok,
          count: skills.length,
        },
        null,
        2
      )
    );

    return ok;
  }

  if (ok) {
    console.log(`All ${skills.length} skill(s) are valid.`);

    return true;
  }

  console.error(`Found ${issues.length} skill validation issue(s):`);

  for (const issue of issues) {
    console.error(`  - ${issue.skill}: ${issue.message}`);
  }

  return false;
};

export const registerSkillsCommand = (program: Command) => {
  const skills = program
    .command("skills")
    .description("Manage shared skills (SKILL.md) across agent harnesses");

  skills
    .command("list")
    .description("List shared skills and their target sync status")
    .option("--json", "Output as JSON")
    .action(async (opts: SkillsListOptions) => {
      await runSkillsList(opts);
    });

  skills
    .command("sync")
    .description("Sync skills from source directory to configured targets")
    .option("--prune", "Remove stale home-repo managed links/copies in targets")
    .option("--dry-run", "Preview changes without modifying files")
    .option("--json", "Output sync actions as JSON")
    .action(async (opts: SkillsSyncOptions) => {
      await runSkillsSync(opts);
    });

  skills
    .command("validate")
    .description("Validate SKILL.md presence, frontmatter, and unique names")
    .option("--json", "Output validation result as JSON")
    .action(async (opts: SkillsValidateOptions) => {
      const ok = await runSkillsValidate(opts);

      if (!ok) {
        process.exitCode = 1;
      }
    });
};
