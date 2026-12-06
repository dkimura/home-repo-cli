import type { Command } from "commander";

import { DEFAULT_SKILLS_SOURCE_DIR, loadConfig } from "../core/config.ts";
import type { ImportSkillsReport } from "../core/skills-import.ts";
import { importSkillsFromRepos } from "../core/skills-import.ts";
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

export interface SkillsImportOptions {
  apply?: boolean;
  repo?: string[];
  skill?: string[];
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
    console.log(`No skills found in ${DEFAULT_SKILLS_SOURCE_DIR}/.`);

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

const printEmptySkillsImportReport = (report: ImportSkillsReport) => {
  if (
    report.scannedRepos.length === 0 &&
    report.skippedUnclonedRepos.length > 0
  ) {
    console.log(
      `No cloned repositories to scan (skipped uncloned: ${report.skippedUnclonedRepos.join(", ")}).`
    );

    return;
  }

  if (report.unmatchedSkills.length > 0) {
    console.log(
      `No skills matched filter(s): ${report.unmatchedSkills.join(", ")}.`
    );
  } else {
    console.log("No skills found in scanned child repositories.");
  }

  if (report.skippedUnclonedRepos.length > 0) {
    console.log(
      `\nSkipped uncloned repo(s): ${report.skippedUnclonedRepos.join(", ")}`
    );
  }
};

const printSkillsImportReport = (report: ImportSkillsReport, json = false) => {
  if (json) {
    console.log(JSON.stringify(report, null, 2));

    return;
  }

  if (report.items.length === 0) {
    printEmptySkillsImportReport(report);

    return;
  }

  for (const item of report.items) {
    const detailSuffix =
      item.detail !== undefined && item.detail !== ""
        ? ` (${item.detail})`
        : "";

    console.log(
      `[${item.status}] ${item.dirName} <- ${item.repo}:${item.sourcePath}${detailSuffix}`
    );
  }

  if (report.unmatchedSkills.length > 0) {
    console.log(
      `\nUnmatched --skill filter(s): ${report.unmatchedSkills.join(", ")}`
    );
  }

  if (report.skippedUnclonedRepos.length > 0) {
    console.log(
      `\nSkipped uncloned repo(s): ${report.skippedUnclonedRepos.join(", ")}`
    );
  }

  if (!report.applied && report.items.some((i) => i.status === "candidate")) {
    console.log(
      `\nRe-run with --apply to copy candidate skill(s) into ${report.destination}/.`
    );
  }

  if (report.applied) {
    const importedCount = report.items.filter(
      (i) => i.status === "imported"
    ).length;

    if (importedCount > 0) {
      console.log(
        `\nImported ${importedCount} skill(s) into ${report.destination}/. Run "home-repo skills validate" and "home-repo skills sync" to activate them.`
      );
    }
  }
};

export const runSkillsImport = async (options: SkillsImportOptions) => {
  const rootDir = await findHomeRepoRoot(options.cwd);

  if (rootDir === null) {
    throw new Error(
      `Could not find ${CONFIG_FILENAME}. Run "home-repo init" first.`
    );
  }

  const config = await loadConfig(rootDir);

  const report = await importSkillsFromRepos(rootDir, config, {
    apply: options.apply,
    repos: options.repo,
    skills: options.skill,
  });

  printSkillsImportReport(report, options.json === true);

  return report;
};

const collectOptionValues = (value: string, previous: string[]) => [
  ...previous,
  value,
];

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

  skills
    .command("import")
    .description(
      "Scan cloned child repositories for skills and copy candidates into the Home Repo skills directory"
    )
    .option(
      "--apply",
      "Copy candidate skills into the Home Repo skills source directory (otherwise preview only)"
    )
    .option(
      "--repo <name>",
      "Limit scan to specific registered repository(ies) (repeatable)",
      collectOptionValues,
      []
    )
    .option(
      "--skill <name>",
      "Filter discovered skills by directory name or frontmatter name (repeatable)",
      collectOptionValues,
      []
    )
    .option("--json", "Output import report as JSON")
    .action(async (opts: SkillsImportOptions) => {
      const report = await runSkillsImport(opts);

      if (report.hasErrors) {
        process.exitCode = 1;
      }
    });
};
