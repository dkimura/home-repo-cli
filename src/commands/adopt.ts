import type { Dirent } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";

import type { Command } from "commander";

import type { HomeRepoConfig, RepoEntry } from "../core/config.ts";
import {
  appendReposToConfigFile,
  getRepoRelativePath,
  loadConfig,
  resolveDefaultConcurrency,
} from "../core/config.ts";
import { applyDocsChanges, planDocsChanges } from "../core/docs.ts";
import { cloneRepo, getOriginUrl, isGitRepo } from "../core/git.ts";
import { syncGitignore } from "../core/gitignore.ts";
import { mapWithConcurrency } from "../utils/concurrency.ts";
import {
  areGitUrlsEquivalent,
  CONFIG_FILENAME,
  findHomeRepoRoot,
  inferRepoNameFromUrl,
  isInsideOrSameDir,
  normalizeGitUrl,
  redactGitUrl,
  resolveSafePath,
  toPosixPath,
} from "../utils/paths.ts";

const SKIP_SCAN_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  "vendor",
  "target",
]);

const SKIPPED_NO_ORIGIN = "skipped-no-origin" as const;

export interface AdoptOptions {
  area?: string;
  dryRun?: boolean;
  json?: boolean;
  cwd?: string;
}

export const ADOPTED_ACTIONS = [
  "adopted",
  "would-adopt",
  SKIPPED_NO_ORIGIN,
] as const;

export type AdoptedAction = (typeof ADOPTED_ACTIONS)[number];

export interface AdoptedItem {
  name: string;
  path: string;
  url: string;
  action: AdoptedAction;
}

const printAdoptResults = (
  results: readonly AdoptedItem[],
  reposDir: string,
  dryRun: boolean,
  json = false
) => {
  if (json) {
    console.log(JSON.stringify({ dryRun, items: results }, null, 2));

    return;
  }

  if (results.length === 0) {
    console.log(`No unregistered git repositories found in ${reposDir}/.`);

    return;
  }

  for (const item of results) {
    console.log(`[${item.action}] ${item.name} (${item.path})`);
  }
};

export const runAdopt = async (options: AdoptOptions) => {
  const rootDir = await findHomeRepoRoot(options.cwd);

  if (rootDir === null) {
    throw new Error(
      `Could not find ${CONFIG_FILENAME}. Run "home-repo init" first.`
    );
  }

  let config = await loadConfig(rootDir);
  const reposDirPath = resolveSafePath(rootDir, config.reposDir);

  const registeredTopDirs = new Set(
    config.repos.map((repo) => {
      const rel = getRepoRelativePath(config, repo);

      const under = path.posix.relative(toPosixPath(config.reposDir), rel);

      return under.split("/")[0] ?? repo.name;
    })
  );

  let entries: Dirent[];

  try {
    entries = await readdir(reposDirPath, { withFileTypes: true });
  } catch {
    entries = [];
  }

  const candidateDirs = entries
    .filter(
      (e) =>
        e.isDirectory() &&
        !e.name.startsWith(".") &&
        !registeredTopDirs.has(e.name)
    )
    .toSorted((a, b) => a.name.localeCompare(b.name));

  const inspected = await Promise.all(
    candidateDirs.map(async (entry) => {
      const absPath = path.join(reposDirPath, entry.name);
      const isRepo = await isGitRepo(absPath);

      if (!isRepo) {
        return null;
      }

      const originUrl = await getOriginUrl(absPath);

      return {
        originUrl,
        dirName: entry.name,
        relPath: toPosixPath(path.posix.join(config.reposDir, entry.name)),
      };
    })
  );

  const dryRun = options.dryRun === true;
  const results: AdoptedItem[] = [];
  const toAppend: RepoEntry[] = [];

  for (const item of inspected) {
    if (item === null) {
      continue;
    }

    if (item.originUrl === null) {
      results.push({
        action: SKIPPED_NO_ORIGIN,
        name: item.dirName,
        path: item.relPath,
        url: "",
      });
    } else {
      const entry: RepoEntry = {
        name: item.dirName,
        url: item.originUrl,
      };

      if (options.area !== undefined && options.area !== "") {
        entry.area = options.area;
      }

      if (dryRun) {
        results.push({
          action: "would-adopt",
          name: entry.name,
          path: item.relPath,
          url: entry.url,
        });
      } else {
        toAppend.push(entry);
        results.push({
          action: "adopted",
          name: entry.name,
          path: item.relPath,
          url: entry.url,
        });
      }
    }
  }

  if (!dryRun && toAppend.length > 0) {
    config = await appendReposToConfigFile(rootDir, toAppend);
    await syncGitignore(rootDir, config);
    const docChanges = await planDocsChanges(rootDir, config);
    await applyDocsChanges(docChanges);
  }

  printAdoptResults(results, config.reposDir, dryRun, options.json);

  return results;
};

export interface ImportOptions {
  from: string;
  apply?: boolean;
  clone: boolean;
  area?: string;
  maxDepth: number;
  json?: boolean;
  cwd?: string;
}

export const IMPORT_STATUSES = [
  "candidate",
  "already-registered",
  "name-conflict",
  "imported",
  "failed",
  SKIPPED_NO_ORIGIN,
] as const;

export type ImportStatus = (typeof IMPORT_STATUSES)[number];

export interface DiscoveredExternalRepo {
  name: string;
  url: string;
  sourcePath: string;
  status: ImportStatus;
  detail?: string;
}

const listChildDirectories = async (dir: string, excludedRoot: string) => {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const dirs: string[] = [];

    for (const entry of entries) {
      if (
        entry.isDirectory() &&
        !entry.name.startsWith(".") &&
        !SKIP_SCAN_DIRS.has(entry.name)
      ) {
        const childPath = path.join(dir, entry.name);

        if (!isInsideOrSameDir(childPath, excludedRoot)) {
          dirs.push(childPath);
        }
      }
    }

    return dirs;
  } catch {
    const empty: string[] = [];

    return empty;
  }
};

const safeRealpath = async (target: string) => {
  try {
    return await realpath(target);
  } catch {
    return path.resolve(target);
  }
};

const scanGitReposUnder = async (
  baseDir: string,
  maxDepth: number,
  excludedRoot: string
) => {
  const [resolvedBase, resolvedExcluded] = await Promise.all([
    safeRealpath(baseDir),
    safeRealpath(excludedRoot),
  ]);

  const found: string[] = [];

  const expandFrontier = async (frontier: string[], depth: number) => {
    if (depth > maxDepth || frontier.length === 0) {
      return;
    }

    const nextFrontier: string[] = [];

    await Promise.all(
      frontier.map(async (dir) => {
        const realDir = await safeRealpath(dir);

        if (isInsideOrSameDir(realDir, resolvedExcluded)) {
          return;
        }

        if (depth > 0 && (await isGitRepo(realDir))) {
          found.push(realDir);

          return;
        }

        if (depth < maxDepth) {
          const children = await listChildDirectories(
            realDir,
            resolvedExcluded
          );

          nextFrontier.push(...children);
        }
      })
    );

    await expandFrontier(nextFrontier, depth + 1);
  };

  await expandFrontier([resolvedBase], 0);

  return found.toSorted((a, b) => a.localeCompare(b));
};

const inferImportRepoName = (originUrl: string, sourcePath: string) => {
  try {
    return inferRepoNameFromUrl(originUrl);
  } catch {
    return path.basename(sourcePath);
  }
};

const classifyExternalRepos = (
  inspected: readonly { originUrl: string | null; sourcePath: string }[],
  config: HomeRepoConfig,
  options: ImportOptions
) => {
  const existingUrls = new Set(config.repos.map((r) => normalizeGitUrl(r.url)));

  const seenBatchNames = new Set(config.repos.map((r) => r.name));
  const items: DiscoveredExternalRepo[] = [];
  const toImport: RepoEntry[] = [];

  for (const row of inspected) {
    if (row.originUrl === null) {
      items.push({
        name: path.basename(row.sourcePath),
        sourcePath: row.sourcePath,
        status: SKIPPED_NO_ORIGIN,
        url: "",
      });
    } else {
      const name = inferImportRepoName(row.originUrl, row.sourcePath);
      const normalizedOrigin = normalizeGitUrl(row.originUrl);

      if (existingUrls.has(normalizedOrigin)) {
        items.push({
          name,
          sourcePath: row.sourcePath,
          status: "already-registered",
          url: row.originUrl,
        });
      } else if (seenBatchNames.has(name)) {
        items.push({
          name,
          detail: `name "${name}" conflicts with another repository; add manually with --name`,
          sourcePath: row.sourcePath,
          status: "name-conflict",
          url: row.originUrl,
        });
      } else {
        seenBatchNames.add(name);
        existingUrls.add(normalizedOrigin);

        const entry: RepoEntry = {
          name,
          url: row.originUrl,
        };

        if (options.area !== undefined && options.area !== "") {
          entry.area = options.area;
        }

        if (options.apply === true) {
          toImport.push(entry);
          items.push({
            name,
            sourcePath: row.sourcePath,
            status: "imported",
            url: row.originUrl,
          });
        } else {
          items.push({
            name,
            sourcePath: row.sourcePath,
            status: "candidate",
            url: row.originUrl,
          });
        }
      }
    }
  }

  return { items, toImport };
};

const printImportResults = (
  items: readonly DiscoveredExternalRepo[],
  options: ImportOptions,
  reposDir: string,
  hasErrors: boolean
) => {
  if (options.json === true) {
    console.log(
      JSON.stringify(
        {
          hasErrors,
          items,
          applied: options.apply === true,
          from: path.resolve(options.from),
        },
        null,
        2
      )
    );

    return;
  }

  if (items.length === 0) {
    console.log(`No git repositories found under ${options.from}.`);

    return;
  }

  for (const item of items) {
    const detailSuffix =
      item.detail !== undefined && item.detail !== ""
        ? ` (${item.detail})`
        : "";

    console.log(
      `[${item.status}] ${item.name} -> ${item.url || item.sourcePath}${detailSuffix}`
    );
  }

  if (options.apply !== true && items.some((i) => i.status === "candidate")) {
    console.log(
      `\nRe-run with --apply to register and clone into ${reposDir}/.`
    );
  }
};

const applyImportedRepos = async (
  rootDir: string,
  baseConfig: HomeRepoConfig,
  toImport: readonly RepoEntry[],
  items: DiscoveredExternalRepo[],
  shouldClone: boolean
) => {
  let hasErrors = false;

  const preChecks = await Promise.all(
    toImport.map(async (entry) => {
      const relPath = getRepoRelativePath(baseConfig, entry);
      const targetDir = resolveSafePath(rootDir, relPath);

      if (!(await isGitRepo(targetDir))) {
        return { entry, ok: true as const };
      }

      const existingOrigin = await getOriginUrl(targetDir);

      if (
        existingOrigin === null ||
        !areGitUrlsEquivalent(existingOrigin, entry.url)
      ) {
        return {
          entry,
          error: `existing repository at ${relPath} has mismatched origin "${existingOrigin === null ? "none" : redactGitUrl(existingOrigin)}" (expected "${redactGitUrl(entry.url)}")`,
          ok: false as const,
        };
      }

      return { entry, ok: true as const };
    })
  );

  const validToImport: RepoEntry[] = [];

  for (const check of preChecks) {
    if (check.ok) {
      validToImport.push(check.entry);
    } else {
      hasErrors = true;

      const item = items.find(
        (i) => i.name === check.entry.name && i.status === "imported"
      );

      if (item !== undefined) {
        item.status = "failed";
        item.detail = check.error;
      }
    }
  }

  if (validToImport.length === 0) {
    return { config: baseConfig, hasErrors };
  }

  const config = await appendReposToConfigFile(rootDir, validToImport);

  if (shouldClone) {
    const cloneOutcomes = await mapWithConcurrency(
      validToImport,
      resolveDefaultConcurrency(),
      async (entry) => {
        const relPath = getRepoRelativePath(config, entry);
        const targetDir = resolveSafePath(rootDir, relPath);

        if (await isGitRepo(targetDir)) {
          return { name: entry.name, ok: true };
        }

        try {
          await cloneRepo(entry.url, targetDir, entry.branch);

          return { name: entry.name, ok: true };
        } catch (error) {
          return {
            error: error instanceof Error ? error.message : String(error),
            name: entry.name,
            ok: false,
          };
        }
      }
    );

    for (const outcome of cloneOutcomes) {
      if (!outcome.ok) {
        hasErrors = true;

        const item = items.find(
          (i) => i.name === outcome.name && i.status === "imported"
        );

        if (item !== undefined) {
          item.status = "failed";
          item.detail = outcome.error;
        }
      }
    }
  }

  await syncGitignore(rootDir, config);
  const docChanges = await planDocsChanges(rootDir, config);
  await applyDocsChanges(docChanges);

  return { config, hasErrors };
};

export const runImport = async (options: ImportOptions) => {
  const rootDir = await findHomeRepoRoot(options.cwd);

  if (rootDir === null) {
    throw new Error(
      `Could not find ${CONFIG_FILENAME}. Run "home-repo init" first.`
    );
  }

  const fromPath = path.resolve(options.from);

  try {
    const fromStat = await stat(fromPath);

    if (!fromStat.isDirectory()) {
      throw new Error(`Import source is not a directory: ${fromPath}`);
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Import source")) {
      throw error;
    }

    throw new Error(`Import source directory does not exist: ${fromPath}`, {
      cause: error,
    });
  }

  const [loadedConfig, repoDirs] = await Promise.all([
    loadConfig(rootDir),
    scanGitReposUnder(fromPath, options.maxDepth, rootDir),
  ]);

  let config = loadedConfig;

  const inspected = await Promise.all(
    repoDirs.map(async (repoDir) => ({
      originUrl: await getOriginUrl(repoDir),
      sourcePath: repoDir,
    }))
  );

  const { items, toImport } = classifyExternalRepos(inspected, config, options);
  let hasErrors = false;

  if (options.apply === true && toImport.length > 0) {
    ({ config, hasErrors } = await applyImportedRepos(
      rootDir,
      config,
      toImport,
      items,
      options.clone
    ));
  }

  printImportResults(items, options, config.reposDir, hasErrors);

  if (hasErrors) {
    process.exitCode = 1;
  }

  return items;
};

export const registerAdoptAndImportCommands = (program: Command) => {
  program
    .command("adopt")
    .description(
      "Register unregistered git repositories already present under reposDir"
    )
    .option("-a, --area <area>", "Assign an area to adopted repositories")
    .option("--dry-run", "Preview repositories that would be adopted")
    .option("--json", "Output result as JSON")
    .action(async (opts: AdoptOptions) => {
      await runAdopt(opts);
    });

  program
    .command("import")
    .description(
      "Scan an existing directory (e.g. ghq root) for git repos and import them into Home Repo"
    )
    .requiredOption("--from <dir>", "Directory to scan for git repositories")
    .option(
      "--apply",
      "Register discovered repositories (otherwise preview only)"
    )
    .option("--no-clone", "When using --apply, register without cloning yet")
    .option("-a, --area <area>", "Assign an area to imported repositories")
    .option(
      "--max-depth <number>",
      "Maximum directory depth to scan",
      (val) => {
        const parsed = Math.trunc(Number(val));

        if (Number.isNaN(parsed) || parsed < 1) {
          throw new Error("--max-depth must be a positive integer");
        }

        return parsed;
      },
      4
    )
    .option("--json", "Output result as JSON")
    .action(async (opts: ImportOptions) => {
      await runImport(opts);
    });
};
