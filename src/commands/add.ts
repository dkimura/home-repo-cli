import { constants } from "node:fs";
import { access } from "node:fs/promises";
import path from "node:path";

import type { Command } from "commander";

import type { RepoEntry } from "../core/config.ts";
import {
  appendRepoToConfigFile,
  getRepoRelativePath,
  validateCandidateRepoAddition,
} from "../core/config.ts";
import { applyDocsChanges, planDocsChanges } from "../core/docs.ts";
import { cloneRepo, isGitRepo } from "../core/git.ts";
import { syncGitignore } from "../core/gitignore.ts";
import {
  CONFIG_FILENAME,
  inferRepoNameFromUrl,
  isRelativeLocalGitSource,
  redactGitUrl,
  resolveSafePath,
} from "../utils/paths.ts";
import {
  assertExistingDirectory,
  canonicalizeLocalGitSource,
  loadHomeRepoContext,
  resolveCommandCwd,
  safeRealpath,
  verifyRepoOrigin,
} from "./shared.ts";

export interface AddOptions {
  name?: string;
  desc?: string;
  area?: string;
  branch?: string;
  path?: string;
  sync: boolean;
  cwd?: string;
}

const buildRepoEntry = (name: string, url: string, options: AddOptions) => {
  const entry: RepoEntry = {
    name,
    url,
  };

  if (options.desc !== undefined && options.desc !== "") {
    entry.description = options.desc;
  }

  if (options.area !== undefined && options.area !== "") {
    entry.area = options.area;
  }

  if (options.path !== undefined && options.path !== "") {
    entry.path = options.path;
  }

  if (options.branch !== undefined && options.branch !== "") {
    entry.branch = options.branch;
  }

  return entry;
};

export const runAdd = async (url: string, options: AddOptions) => {
  const effectiveCwd =
    options.cwd === undefined
      ? await safeRealpath(process.cwd())
      : await assertExistingDirectory(options.cwd);

  const [{ config, rootDir }, resolvedUrl] = await Promise.all([
    loadHomeRepoContext(effectiveCwd),
    isRelativeLocalGitSource(url)
      ? canonicalizeLocalGitSource(url, effectiveCwd)
      : Promise.resolve(url),
  ]);

  const name = options.name ?? inferRepoNameFromUrl(url);

  if (config.repos.some((r) => r.name === name)) {
    throw new Error(
      `Repository "${name}" already exists in ${CONFIG_FILENAME}.`
    );
  }

  const entry = buildRepoEntry(name, resolvedUrl, options);
  const candidateConfig = validateCandidateRepoAddition(config, entry);

  const relPath = getRepoRelativePath(candidateConfig, entry);
  const targetDir = resolveSafePath(rootDir, relPath);

  if (options.sync) {
    await Promise.all([
      access(path.join(rootDir, CONFIG_FILENAME), constants.W_OK),
      syncGitignore(rootDir, candidateConfig, true),
      planDocsChanges(rootDir, candidateConfig),
    ]);

    if (await isGitRepo(targetDir)) {
      const originCheck = await verifyRepoOrigin(
        targetDir,
        entry.url,
        effectiveCwd
      );

      if (!originCheck.ok) {
        throw new Error(
          `Existing repository at ${relPath} has origin "${originCheck.actualUrl === null ? "none" : redactGitUrl(originCheck.actualUrl)}" which does not match "${redactGitUrl(entry.url)}".`
        );
      }

      console.log(`  - already cloned at ${relPath}`);
    } else {
      console.log(`  - cloning into ${relPath}...`);
      await cloneRepo(entry.url, targetDir, entry.branch);
    }
  }

  const updatedConfig = await appendRepoToConfigFile(rootDir, entry);

  console.log(
    `Added "${name}" (${redactGitUrl(resolvedUrl)}) to ${CONFIG_FILENAME}`
  );

  if (!options.sync) {
    return;
  }

  await syncGitignore(rootDir, updatedConfig);
  const docChanges = await planDocsChanges(rootDir, updatedConfig);
  await applyDocsChanges(docChanges);

  for (const change of docChanges) {
    if (change.action !== "unchanged") {
      console.log(`  - ${change.relativePath} (${change.action})`);
    }
  }
};

export const registerAddCommand = (program: Command) => {
  program
    .command("add <url>")
    .description("Add a child repository to home-repo.yaml")
    .option(
      "-n, --name <name>",
      "Repository name (defaults to name inferred from URL)"
    )
    .option("-d, --desc <description>", "Short description of the repository")
    .option(
      "-a, --area <area>",
      "Area name for progressive disclosure grouping"
    )
    .option("-b, --branch <branch>", "Branch to checkout when cloning")
    .option("-p, --path <relativePath>", "Relative path under reposDir")
    .option(
      "--no-sync",
      "Only update home-repo.yaml without cloning or regenerating docs"
    )
    .action(async (url: string, opts: AddOptions, command: Command) => {
      await runAdd(url, { ...opts, cwd: await resolveCommandCwd(command) });
    });
};
