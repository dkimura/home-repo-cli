import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";

import type { Command } from "commander";

import type { HomeRepoConfig, RepoEntry } from "../core/config.ts";
import {
  appendReposToConfigFile,
  getRepoRelativePath,
  loadConfig,
} from "../core/config.ts";
import { applyDocsChanges, planDocsChanges } from "../core/docs.ts";
import { cloneRepo, getOriginUrl, isGitRepo } from "../core/git.ts";
import { syncGitignore } from "../core/gitignore.ts";
import {
  CONFIG_FILENAME,
  findHomeRepoRoot,
  inferRepoNameFromUrl,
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

export interface AdoptOptions {
  area?: string;
  dryRun?: boolean;
  json?: boolean;
  cwd?: string;
}

const SKIPPED_NO_ORIGIN = "skipped-no-origin" as const;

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
  const reposDirPath = resolveSafePath(rootDir, config.settings.reposDir);

  const registeredTopDirs = new Set(
    config.repos.map((repo) => {
      const rel = getRepoRelativePath(config, repo);

      const under = path.posix.relative(
        toPosixPath(config.settings.reposDir),
        rel
      );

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
        relPath: toPosixPath(
          path.posix.join(config.settings.reposDir, entry.name)
        ),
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

  printAdoptResults(results, config.settings.reposDir, dryRun, options.json);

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
  "imported",
  SKIPPED_NO_ORIGIN,
] as const;

export type ImportStatus = (typeof IMPORT_STATUSES)[number];

export interface DiscoveredExternalRepo {
  name: string;
  url: string;
  sourcePath: string;
  status: ImportStatus;
}

const listChildDirectories = async (dir: string) => {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const dirs: string[] = [];

    for (const entry of entries) {
      if (
        entry.isDirectory() &&
        !entry.name.startsWith(".") &&
        !SKIP_SCAN_DIRS.has(entry.name)
      ) {
        dirs.push(path.join(dir, entry.name));
      }
    }

    return dirs;
  } catch {
    const empty: string[] = [];

    return empty;
  }
};

const scanGitReposUnder = async (baseDir: string, maxDepth: number) => {
  const found: string[] = [];

  const expandFrontier = async (frontier: string[], depth: number) => {
    if (depth > maxDepth || frontier.length === 0) {
      return;
    }

    const nextFrontier: string[] = [];

    await Promise.all(
      frontier.map(async (dir) => {
        if (depth > 0 && (await isGitRepo(dir))) {
          found.push(dir);

          return;
        }

        if (depth < maxDepth) {
          const children = await listChildDirectories(dir);
          nextFrontier.push(...children);
        }
      })
    );

    await expandFrontier(nextFrontier, depth + 1);
  };

  await expandFrontier([path.resolve(baseDir)], 0);

  return found.toSorted((a, b) => a.localeCompare(b));
};

const classifyExternalRepos = (
  inspected: readonly { originUrl: string | null; sourcePath: string }[],
  config: HomeRepoConfig,
  options: ImportOptions
) => {
  const existingUrls = new Set(config.repos.map((r) => r.url));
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
      const name = inferRepoNameFromUrl(row.originUrl);

      if (seenBatchNames.has(name) || existingUrls.has(row.originUrl)) {
        items.push({
          name,
          sourcePath: row.sourcePath,
          status: "already-registered",
          url: row.originUrl,
        });
      } else {
        seenBatchNames.add(name);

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

export const runImport = async (options: ImportOptions) => {
  const rootDir = await findHomeRepoRoot(options.cwd);

  if (rootDir === null) {
    throw new Error(
      `Could not find ${CONFIG_FILENAME}. Run "home-repo init" first.`
    );
  }

  const [loadedConfig, repoDirs] = await Promise.all([
    loadConfig(rootDir),
    scanGitReposUnder(options.from, options.maxDepth),
  ]);

  let config = loadedConfig;

  const inspected = await Promise.all(
    repoDirs.map(async (repoDir) => ({
      originUrl: await getOriginUrl(repoDir),
      sourcePath: repoDir,
    }))
  );

  const { items, toImport } = classifyExternalRepos(inspected, config, options);

  if (options.apply === true && toImport.length > 0) {
    config = await appendReposToConfigFile(rootDir, toImport);

    if (options.clone) {
      await Promise.all(
        toImport.map(async (entry) => {
          const relPath = getRepoRelativePath(config, entry);
          const targetDir = resolveSafePath(rootDir, relPath);

          if (!(await isGitRepo(targetDir))) {
            await cloneRepo(entry.url, targetDir, entry.branch);
          }
        })
      );
    }

    await syncGitignore(rootDir, config);
    const docChanges = await planDocsChanges(rootDir, config);
    await applyDocsChanges(docChanges);
  }

  if (options.json === true) {
    console.log(
      JSON.stringify(
        {
          items,
          applied: options.apply === true,
          from: path.resolve(options.from),
        },
        null,
        2
      )
    );

    return items;
  }

  if (items.length === 0) {
    console.log(`No git repositories found under ${options.from}.`);

    return items;
  }

  for (const item of items) {
    console.log(
      `[${item.status}] ${item.name} -> ${item.url || item.sourcePath}`
    );
  }

  if (options.apply !== true && items.some((i) => i.status === "candidate")) {
    console.log(
      `\nRe-run with --apply to register and clone into ${config.settings.reposDir}/.`
    );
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
