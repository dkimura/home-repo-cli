import type { Dirent } from "node:fs";
import { constants } from "node:fs";
import { access, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";

import type { Command } from "commander";

import type { HomeRepoConfig, RepoEntry } from "../core/config.ts";
import {
  appendReposToConfigFile,
  FORBIDDEN_REPO_NAMES,
  getRepoRelativePath,
  resolveDefaultConcurrency,
  validateCandidateRepoAddition,
} from "../core/config.ts";
import { applyDocsChanges, planDocsChanges } from "../core/docs.ts";
import { cloneRepo, getOriginUrl, isGitRepo } from "../core/git.ts";
import { syncGitignore } from "../core/gitignore.ts";
import { mapWithConcurrency } from "../utils/concurrency.ts";
import {
  CONFIG_FILENAME,
  inferRepoNameFromUrl,
  isInsideOrSameDir,
  isSafeRelativePath,
  normalizeRelativePosixPath,
  redactGitUrl,
  resolveSafePath,
  toPosixPath,
} from "../utils/paths.ts";
import {
  assertExistingDirectory,
  canonicalizeLocalGitSource,
  loadHomeRepoContext,
  parsePositiveIntOption,
  resolveCommandCwd,
  safeRealpath,
  toGitSourceIdentityKey,
  validateOptionalAreaOption,
  verifyRepoOrigin,
} from "./shared.ts";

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
const SKIPPED_CONFLICT = "skipped-conflict" as const;
const SKIPPED_DUPLICATE = "skipped-duplicate" as const;
const NAME_CONFLICT = "name-conflict" as const;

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
  SKIPPED_CONFLICT,
] as const;

export type AdoptedAction = (typeof ADOPTED_ACTIONS)[number];

export interface AdoptedItem {
  name: string;
  path: string;
  url: string;
  action: AdoptedAction;
  detail?: string;
}

const hasConflictingRepoPath = (
  relPath: string,
  seenLowerPaths: ReadonlySet<string>
) => {
  const lower = relPath.toLowerCase();

  for (const existing of seenLowerPaths) {
    if (
      lower === existing ||
      lower.startsWith(`${existing}/`) ||
      existing.startsWith(`${lower}/`)
    ) {
      return true;
    }
  }

  return false;
};

const formatDetailSuffix = (detail?: string) =>
  detail !== undefined && detail !== "" ? ` (${detail})` : "";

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
    console.log(
      `[${item.action}] ${item.name} (${item.path})${formatDetailSuffix(item.detail)}`
    );
  }
};

const classifySingleAdoptCandidate = (
  item: {
    originUrl: string | null;
    dirName: string;
    relPath: string;
  },
  state: {
    existingNames: Set<string>;
    seenLowerPaths: Set<string>;
  },
  area: string | null,
  dryRun: boolean
) => {
  if (item.originUrl === null) {
    return {
      result: {
        action: SKIPPED_NO_ORIGIN,
        name: item.dirName,
        path: item.relPath,
        url: "",
      } satisfies AdoptedItem,
    };
  }

  if (
    FORBIDDEN_REPO_NAMES.has(item.dirName) ||
    !isSafeRelativePath(item.dirName)
  ) {
    return {
      result: {
        action: SKIPPED_CONFLICT,
        detail: `name "${item.dirName}" is reserved or invalid`,
        name: item.dirName,
        path: item.relPath,
        url: item.originUrl,
      } satisfies AdoptedItem,
    };
  }

  if (state.existingNames.has(item.dirName)) {
    return {
      result: {
        action: SKIPPED_CONFLICT,
        detail: `repository "${item.dirName}" already exists in ${CONFIG_FILENAME}`,
        name: item.dirName,
        path: item.relPath,
        url: item.originUrl,
      } satisfies AdoptedItem,
    };
  }

  if (hasConflictingRepoPath(item.relPath, state.seenLowerPaths)) {
    return {
      result: {
        action: SKIPPED_CONFLICT,
        detail: `target path "${item.relPath}" conflicts with another repository`,
        name: item.dirName,
        path: item.relPath,
        url: item.originUrl,
      } satisfies AdoptedItem,
    };
  }

  state.existingNames.add(item.dirName);
  state.seenLowerPaths.add(item.relPath.toLowerCase());

  const entry: RepoEntry = {
    name: item.dirName,
    url: item.originUrl,
  };

  if (area !== null) {
    entry.area = area;
  }

  if (dryRun) {
    return {
      result: {
        action: "would-adopt",
        name: entry.name,
        path: item.relPath,
        url: entry.url,
      } satisfies AdoptedItem,
    };
  }

  return {
    entry,
    result: {
      action: "adopted",
      name: entry.name,
      path: item.relPath,
      url: entry.url,
    } satisfies AdoptedItem,
  };
};

const classifyAdoptCandidates = (
  inspected: readonly {
    originUrl: string | null;
    dirName: string;
    relPath: string;
  }[],
  config: HomeRepoConfig,
  area: string | null,
  dryRun: boolean
) => {
  const state = {
    existingNames: new Set(config.repos.map((r) => r.name)),
    seenLowerPaths: new Set(
      config.repos.map((r) => getRepoRelativePath(config, r).toLowerCase())
    ),
  };

  const results: AdoptedItem[] = [];
  const toAppend: RepoEntry[] = [];

  for (const item of inspected) {
    const classified = classifySingleAdoptCandidate(item, state, area, dryRun);
    results.push(classified.result);

    if (classified.entry !== undefined) {
      toAppend.push(classified.entry);
    }
  }

  return { results, toAppend };
};

export const runAdopt = async (options: AdoptOptions) => {
  const context = await loadHomeRepoContext(options.cwd);
  let { config } = context;
  const { rootDir } = context;
  const area = validateOptionalAreaOption(config, options.area);
  const reposDirPath = resolveSafePath(rootDir, config.reposDir);

  const registeredExactPaths = new Set(
    config.repos.map((repo) => getRepoRelativePath(config, repo))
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
        !registeredExactPaths.has(
          normalizeRelativePosixPath(
            path.posix.join(toPosixPath(config.reposDir), e.name)
          )
        )
    )
    .toSorted((a, b) => a.name.localeCompare(b.name));

  const inspectedRaw = await mapWithConcurrency(
    candidateDirs,
    resolveDefaultConcurrency(),
    async (entry) => {
      const absPath = path.join(reposDirPath, entry.name);
      const isRepo = await isGitRepo(absPath);

      if (!isRepo) {
        return null;
      }

      const rawOriginUrl = await getOriginUrl(absPath);

      const originUrl =
        rawOriginUrl === null
          ? null
          : await canonicalizeLocalGitSource(rawOriginUrl, absPath);

      return {
        originUrl,
        dirName: entry.name,
        relPath: normalizeRelativePosixPath(
          path.posix.join(toPosixPath(config.reposDir), entry.name)
        ),
      };
    }
  );

  const inspected: {
    originUrl: string | null;
    dirName: string;
    relPath: string;
  }[] = [];

  for (const item of inspectedRaw) {
    if (item !== null) {
      inspected.push(item);
    }
  }

  const dryRun = options.dryRun === true;

  const { results, toAppend } = classifyAdoptCandidates(
    inspected,
    config,
    area,
    dryRun
  );

  if (!dryRun && toAppend.length > 0) {
    let candidateConfig = config;

    for (const entry of toAppend) {
      candidateConfig = validateCandidateRepoAddition(candidateConfig, entry);
    }

    await Promise.all([
      access(path.join(rootDir, CONFIG_FILENAME), constants.W_OK),
      syncGitignore(rootDir, candidateConfig, true),
      planDocsChanges(rootDir, candidateConfig),
    ]);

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
  NAME_CONFLICT,
  "imported",
  "failed",
  SKIPPED_NO_ORIGIN,
  SKIPPED_DUPLICATE,
] as const;

export type ImportStatus = (typeof IMPORT_STATUSES)[number];

export interface DiscoveredExternalRepo {
  name: string;
  url: string;
  sourcePath: string;
  status: ImportStatus;
  detail?: string;
}

export interface ImportReport {
  items: DiscoveredExternalRepo[];
  hasErrors: boolean;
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

        if (await isGitRepo(realDir)) {
          found.push(realDir);

          if (depth > 0) {
            return;
          }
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

const classifySingleExternalRepo = (
  row: {
    originKey: string | null;
    originUrl: string | null;
    sourcePath: string;
  },
  config: HomeRepoConfig,
  state: {
    manifestUrls: ReadonlySet<string>;
    seenBatchNames: Set<string>;
    seenBatchUrls: Set<string>;
    seenLowerPaths: Set<string>;
  },
  options: { apply?: boolean; area: string | null }
) => {
  if (row.originUrl === null || row.originKey === null) {
    return {
      item: {
        name: path.basename(row.sourcePath),
        sourcePath: row.sourcePath,
        status: SKIPPED_NO_ORIGIN,
        url: "",
      } satisfies DiscoveredExternalRepo,
    };
  }

  const name = inferImportRepoName(row.originUrl, row.sourcePath);
  const normalizedOrigin = row.originKey;

  if (state.manifestUrls.has(normalizedOrigin)) {
    return {
      item: {
        name,
        sourcePath: row.sourcePath,
        status: "already-registered",
        url: row.originUrl,
      } satisfies DiscoveredExternalRepo,
    };
  }

  if (state.seenBatchUrls.has(normalizedOrigin)) {
    return {
      item: {
        name,
        detail: `duplicate origin "${redactGitUrl(row.originUrl)}" already discovered in this scan`,
        sourcePath: row.sourcePath,
        status: SKIPPED_DUPLICATE,
        url: row.originUrl,
      } satisfies DiscoveredExternalRepo,
    };
  }

  if (FORBIDDEN_REPO_NAMES.has(name) || !isSafeRelativePath(name)) {
    return {
      item: {
        name,
        detail: `name "${name}" is reserved or invalid; add manually with --name`,
        sourcePath: row.sourcePath,
        status: NAME_CONFLICT,
        url: row.originUrl,
      } satisfies DiscoveredExternalRepo,
    };
  }

  if (state.seenBatchNames.has(name)) {
    return {
      item: {
        name,
        detail: `name "${name}" conflicts with another repository; add manually with --name`,
        sourcePath: row.sourcePath,
        status: NAME_CONFLICT,
        url: row.originUrl,
      } satisfies DiscoveredExternalRepo,
    };
  }

  const candidateRelPath = getRepoRelativePath(config, {
    name,
    url: row.originUrl,
  });

  if (hasConflictingRepoPath(candidateRelPath, state.seenLowerPaths)) {
    return {
      item: {
        name,
        detail: `target path "${candidateRelPath}" conflicts with another repository; add manually with --name or --path`,
        sourcePath: row.sourcePath,
        status: NAME_CONFLICT,
        url: row.originUrl,
      } satisfies DiscoveredExternalRepo,
    };
  }

  state.seenBatchNames.add(name);
  state.seenBatchUrls.add(normalizedOrigin);
  state.seenLowerPaths.add(candidateRelPath.toLowerCase());

  const entry: RepoEntry = {
    name,
    url: row.originUrl,
  };

  if (options.area !== null) {
    entry.area = options.area;
  }

  if (options.apply === true) {
    return {
      entry,
      item: {
        name,
        sourcePath: row.sourcePath,
        status: "imported",
        url: row.originUrl,
      } satisfies DiscoveredExternalRepo,
    };
  }

  return {
    item: {
      name,
      sourcePath: row.sourcePath,
      status: "candidate",
      url: row.originUrl,
    } satisfies DiscoveredExternalRepo,
  };
};

const classifyExternalRepos = (
  inspected: readonly {
    originKey: string | null;
    originUrl: string | null;
    sourcePath: string;
  }[],
  config: HomeRepoConfig,
  manifestUrls: ReadonlySet<string>,
  options: { apply?: boolean; area: string | null }
) => {
  const state = {
    manifestUrls,
    seenBatchNames: new Set(config.repos.map((r) => r.name)),
    seenBatchUrls: new Set<string>(),
    seenLowerPaths: new Set(
      config.repos.map((r) => getRepoRelativePath(config, r).toLowerCase())
    ),
  };

  const items: DiscoveredExternalRepo[] = [];
  const toImport: RepoEntry[] = [];

  for (const row of inspected) {
    const classified = classifySingleExternalRepo(row, config, state, options);
    items.push(classified.item);

    if (classified.entry !== undefined) {
      toImport.push(classified.entry);
    }
  }

  return { items, toImport };
};

const printImportResults = (
  items: readonly DiscoveredExternalRepo[],
  options: ImportOptions,
  fromPath: string,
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
          from: fromPath,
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
    const displayTarget =
      item.url === "" ? item.sourcePath : redactGitUrl(item.url);

    console.log(
      `[${item.status}] ${item.name} -> ${displayTarget}${formatDetailSuffix(item.detail)}`
    );
  }

  if (options.apply !== true && items.some((i) => i.status === "candidate")) {
    console.log(
      `\nRe-run with --apply to register and clone into ${reposDir}/.`
    );
  }
};

const markImportItemFailed = (
  items: DiscoveredExternalRepo[],
  name: string,
  detail: string
) => {
  const item = items.find((i) => i.name === name && i.status === "imported");

  if (item !== undefined) {
    item.status = "failed";
    item.detail = detail;
  }
};

const cloneEntriesBeforeRegister = async (
  rootDir: string,
  baseConfig: HomeRepoConfig,
  candidates: readonly { alreadyExists: boolean; entry: RepoEntry }[],
  items: DiscoveredExternalRepo[]
) => {
  const cloneOutcomes = await mapWithConcurrency(
    candidates,
    resolveDefaultConcurrency(),
    async ({ alreadyExists, entry }) => {
      if (alreadyExists) {
        return { entry, ok: true as const };
      }

      const relPath = getRepoRelativePath(baseConfig, entry);
      const targetDir = resolveSafePath(rootDir, relPath);

      try {
        await cloneRepo(entry.url, targetDir, entry.branch);

        return { entry, ok: true as const };
      } catch (error) {
        return {
          entry,
          error: error instanceof Error ? error.message : String(error),
          ok: false as const,
        };
      }
    }
  );

  const readyToRegister: RepoEntry[] = [];
  let hasErrors = false;

  for (const outcome of cloneOutcomes) {
    if (outcome.ok) {
      readyToRegister.push(outcome.entry);
    } else {
      hasErrors = true;
      markImportItemFailed(items, outcome.entry.name, outcome.error);
    }
  }

  return { hasErrors, readyToRegister };
};

const applyImportedRepos = async (
  rootDir: string,
  baseConfig: HomeRepoConfig,
  toImport: readonly RepoEntry[],
  items: DiscoveredExternalRepo[],
  shouldClone: boolean
) => {
  let hasErrors = false;

  const preChecks = await mapWithConcurrency(
    toImport,
    resolveDefaultConcurrency(),
    async (entry) => {
      const relPath = getRepoRelativePath(baseConfig, entry);
      const targetDir = resolveSafePath(rootDir, relPath);

      if (!(await isGitRepo(targetDir))) {
        return { entry, alreadyExists: false, ok: true as const };
      }

      const originCheck = await verifyRepoOrigin(targetDir, entry.url, rootDir);

      if (!originCheck.ok) {
        return {
          entry,
          error: `existing repository at ${relPath} has mismatched origin "${originCheck.actualUrl === null ? "none" : redactGitUrl(originCheck.actualUrl)}" (expected "${redactGitUrl(entry.url)}")`,
          ok: false as const,
        };
      }

      return { entry, alreadyExists: true, ok: true as const };
    }
  );

  const validCandidates: { alreadyExists: boolean; entry: RepoEntry }[] = [];

  for (const check of preChecks) {
    if (check.ok) {
      validCandidates.push({
        alreadyExists: check.alreadyExists,
        entry: check.entry,
      });
    } else {
      hasErrors = true;
      markImportItemFailed(items, check.entry.name, check.error);
    }
  }

  if (validCandidates.length === 0) {
    return { config: baseConfig, hasErrors };
  }

  let previewConfig = baseConfig;

  for (const candidate of validCandidates) {
    previewConfig = validateCandidateRepoAddition(
      previewConfig,
      candidate.entry
    );
  }

  await Promise.all([
    access(path.join(rootDir, CONFIG_FILENAME), constants.W_OK),
    syncGitignore(rootDir, previewConfig, true),
    planDocsChanges(rootDir, previewConfig),
  ]);

  let readyToRegister: RepoEntry[];

  if (shouldClone) {
    const cloneResult = await cloneEntriesBeforeRegister(
      rootDir,
      baseConfig,
      validCandidates,
      items
    );

    ({ readyToRegister } = cloneResult);
    hasErrors ||= cloneResult.hasErrors;
  } else {
    readyToRegister = validCandidates.map((c) => c.entry);
  }

  if (readyToRegister.length === 0) {
    return { config: baseConfig, hasErrors };
  }

  const config = await appendReposToConfigFile(rootDir, readyToRegister);
  await syncGitignore(rootDir, config);
  const docChanges = await planDocsChanges(rootDir, config);
  await applyDocsChanges(docChanges);

  return { config, hasErrors };
};

export const runImport = async (options: ImportOptions) => {
  const effectiveCwd =
    options.cwd === undefined
      ? await safeRealpath(process.cwd())
      : await assertExistingDirectory(options.cwd);

  const context = await loadHomeRepoContext(effectiveCwd);
  let { config } = context;
  const { rootDir } = context;
  const area = validateOptionalAreaOption(config, options.area);

  const rawFromPath = path.isAbsolute(options.from)
    ? options.from
    : `${effectiveCwd}${path.sep}${options.from}`;

  let fromPath: string;

  try {
    const fromStat = await stat(rawFromPath);

    if (!fromStat.isDirectory()) {
      throw new Error(`Import source is not a directory: ${rawFromPath}`);
    }

    fromPath = await realpath(rawFromPath);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Import source")) {
      throw error;
    }

    throw new Error(`Import source directory does not exist: ${rawFromPath}`, {
      cause: error,
    });
  }

  const [repoDirs, resolvedManifestUrls] = await Promise.all([
    scanGitReposUnder(fromPath, options.maxDepth, rootDir),
    Promise.all(
      config.repos.map(
        async (r) => await toGitSourceIdentityKey(r.url, rootDir)
      )
    ),
  ]);

  const inspected = await mapWithConcurrency(
    repoDirs,
    resolveDefaultConcurrency(),
    async (repoDir) => {
      const rawOriginUrl = await getOriginUrl(repoDir);

      if (rawOriginUrl === null) {
        return {
          originKey: null,
          originUrl: null,
          sourcePath: repoDir,
        };
      }

      const [originKey, originUrl] = await Promise.all([
        toGitSourceIdentityKey(rawOriginUrl, repoDir),
        canonicalizeLocalGitSource(rawOriginUrl, repoDir),
      ]);

      return {
        originKey,
        originUrl,
        sourcePath: repoDir,
      };
    }
  );

  const { items, toImport } = classifyExternalRepos(
    inspected,
    config,
    new Set(resolvedManifestUrls),
    {
      area,
      apply: options.apply,
    }
  );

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

  printImportResults(items, options, fromPath, config.reposDir, hasErrors);

  return { hasErrors, items } satisfies ImportReport;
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
    .action(async (opts: AdoptOptions, command: Command) => {
      await runAdopt({ ...opts, cwd: await resolveCommandCwd(command) });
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
      parsePositiveIntOption("--max-depth"),
      4
    )
    .option("--json", "Output result as JSON")
    .action(async (opts: ImportOptions, command: Command) => {
      const report = await runImport({
        ...opts,
        cwd: await resolveCommandCwd(command),
      });

      if (report.hasErrors) {
        process.exitCode = 1;
      }
    });
};
