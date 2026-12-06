import { realpath, stat } from "node:fs/promises";
import path from "node:path";

import type { Command } from "commander";
import { InvalidArgumentError } from "commander";
import { z } from "zod/v4";

import type { HomeRepoConfig } from "../core/config.ts";
import { areaKeySchema, assertKnownAreas, loadConfig } from "../core/config.ts";
import { getOriginUrl } from "../core/git.ts";
import {
  areGitUrlsEquivalent,
  CONFIG_FILENAME,
  findHomeRepoRoot,
  isNonLocalGitSource,
  isRelativeLocalGitSource,
  normalizeGitUrl,
  redactGitUrl,
} from "../utils/paths.ts";

const globalCwdSchema = z.object({
  cwd: z.string().optional(),
});

/**
 * Resolve a filesystem path to its physical realpath, falling back to `path.resolve` if it does not exist yet.
 */
export const safeRealpath = async (target: string) => {
  try {
    return await realpath(target);
  } catch {
    return path.resolve(target);
  }
};

const LOCAL_UNRESOLVED_KIND = "local-unresolved" as const;

type ResolvedGitSource =
  | { kind: "remote"; value: string }
  | { kind: "local-resolved"; value: string }
  | { kind: typeof LOCAL_UNRESOLVED_KIND; value: string };

const FILE_URL_LOCAL_RE = /^file:\/\/(?:localhost)?(?<filePath>\/[^?#]*)$/iu;

const parseRawFileUrlPath = (trimmed: string) => {
  const match = FILE_URL_LOCAL_RE.exec(trimmed);
  const encodedPath = match?.groups?.filePath;

  if (encodedPath === undefined) {
    return null;
  }

  try {
    const decoded = decodeURIComponent(encodedPath);

    if (decoded.includes("\0")) {
      return null;
    }

    return decoded;
  } catch {
    return null;
  }
};

const resolveRawLocalPath = async (rawTarget: string) => {
  try {
    const resolved = await realpath(rawTarget);

    return {
      kind: "local-resolved",
      value: resolved,
    } satisfies ResolvedGitSource;
  } catch {
    return {
      kind: LOCAL_UNRESOLVED_KIND,
      value: rawTarget,
    } satisfies ResolvedGitSource;
  }
};

const resolveGitSourceThroughFs = async (rawUrl: string, baseDir: string) => {
  if (rawUrl.toLowerCase().startsWith("file://")) {
    const decodedPath = parseRawFileUrlPath(rawUrl);

    if (decodedPath === null) {
      return {
        kind: LOCAL_UNRESOLVED_KIND,
        value: rawUrl,
      } satisfies ResolvedGitSource;
    }

    return await resolveRawLocalPath(decodedPath);
  }

  if (isNonLocalGitSource(rawUrl)) {
    return { kind: "remote", value: rawUrl } satisfies ResolvedGitSource;
  }

  const realBase = await safeRealpath(baseDir);

  const rawTarget = path.isAbsolute(rawUrl)
    ? rawUrl
    : `${realBase}${path.sep}${rawUrl}`;

  return await resolveRawLocalPath(rawTarget);
};

/**
 * Resolve a relative local git repository source through the filesystem (preserving symlink traversal before `..` and keeping unresolved paths anchored without collapsing `..`) while leaving remote URLs, `file://` URLs, SCP/insteadOf aliases, and absolute paths untouched for storage and Git transport.
 */
export const canonicalizeLocalGitSource = async (
  rawUrl: string,
  baseDir: string
) => {
  if (!isRelativeLocalGitSource(rawUrl)) {
    return rawUrl;
  }

  const resolved = await resolveGitSourceThroughFs(rawUrl, baseDir);

  return resolved.value;
};

/**
 * Compute a canonical comparison key for a git source that preserves exact filesystem-resolved paths and unresolved local paths so distinct repositories never collide.
 */
export const toGitSourceIdentityKey = async (
  rawUrl: string,
  baseDir: string
) => {
  const resolved = await resolveGitSourceThroughFs(rawUrl, baseDir);

  if (resolved.kind === "remote") {
    return normalizeGitUrl(resolved.value);
  }

  return `${resolved.kind}:${resolved.value}`;
};

/**
 * Validate that an explicit working directory path exists and is a directory without pre-normalizing away missing segments or symlinks, returning its physical realpath.
 */
export const assertExistingDirectory = async (dirPath: string) => {
  let dirStat: Awaited<ReturnType<typeof stat>>;

  try {
    dirStat = await stat(dirPath);
  } catch (error) {
    throw new Error(`Working directory does not exist: ${dirPath}`, {
      cause: error,
    });
  }

  if (!dirStat.isDirectory()) {
    throw new Error(`Working directory is not a directory: ${dirPath}`);
  }

  return await realpath(dirPath);
};

/**
 * Resolve and validate the global `-C/--cwd` option from a Commander subcommand invocation.
 */
export const resolveCommandCwd = async (command: Command) => {
  const parsed = globalCwdSchema.safeParse(command.optsWithGlobals());

  if (!parsed.success || parsed.data.cwd === undefined) {
    return await safeRealpath(process.cwd());
  }

  return await assertExistingDirectory(parsed.data.cwd);
};

/**
 * Locate the Home Repo root and load its validated `home-repo.yaml`.
 */
export const loadHomeRepoContext = async (cwd?: string) => {
  const startDir =
    cwd === undefined
      ? await safeRealpath(process.cwd())
      : await assertExistingDirectory(cwd);

  const rootDir = await findHomeRepoRoot(startDir);

  if (rootDir === null) {
    throw new Error(
      `Could not find ${CONFIG_FILENAME}. Run "home-repo init" first.`
    );
  }

  const config = await loadConfig(rootDir);

  return { config, rootDir };
};

const formatOriginLabel = (
  raw: string,
  resolved: ResolvedGitSource | null,
  showResolved: boolean
) => {
  const safeRaw = redactGitUrl(raw);

  if (
    !showResolved ||
    resolved === null ||
    resolved.kind === "remote" ||
    isNonLocalGitSource(raw)
  ) {
    return `"${safeRaw}"`;
  }

  const safeResolved = redactGitUrl(resolved.value);

  return safeResolved === safeRaw
    ? `"${safeRaw}"`
    : `"${safeRaw}" [resolved: "${safeResolved}"]`;
};

const formatOriginMismatchDetail = (
  expectedUrl: string,
  resolvedExpected: ResolvedGitSource,
  actualUrl: string | null,
  resolvedActual: ResolvedGitSource | null
) => {
  const safeExpected = redactGitUrl(expectedUrl);
  const safeActual = actualUrl === null ? "none" : redactGitUrl(actualUrl);

  const expectedIsRelative = isRelativeLocalGitSource(expectedUrl);

  const actualIsRelative =
    actualUrl !== null && isRelativeLocalGitSource(actualUrl);

  const showResolved =
    expectedIsRelative ||
    actualIsRelative ||
    (actualUrl !== null && safeExpected === safeActual);

  if (!showResolved) {
    return `origin mismatch (expected "${safeExpected}", got "${safeActual}")`;
  }

  const expectedLabel = formatOriginLabel(
    expectedUrl,
    resolvedExpected,
    showResolved
  );

  const actualLabel =
    actualUrl === null
      ? '"none"'
      : formatOriginLabel(actualUrl, resolvedActual, showResolved);

  const repairHint = expectedIsRelative
    ? `; update the relative URL in ${CONFIG_FILENAME} to an explicit path`
    : "";

  return `origin mismatch (expected ${expectedLabel}, got ${actualLabel}${repairHint})`;
};

const areResolvedGitSourcesEquivalent = (
  actual: ResolvedGitSource,
  expected: ResolvedGitSource
) => {
  if (actual.kind === "remote" && expected.kind === "remote") {
    return areGitUrlsEquivalent(actual.value, expected.value);
  }

  return actual.kind === expected.kind && actual.value === expected.value;
};

/**
 * Verify that an existing git repository's `origin` remote matches `expectedUrl` (resolving local origins through the filesystem against their respective directories).
 */
export const verifyRepoOrigin = async (
  repoDir: string,
  expectedUrl: string,
  expectedBaseDir?: string
) => {
  const [actualUrl, resolvedExpected] = await Promise.all([
    getOriginUrl(repoDir),
    resolveGitSourceThroughFs(expectedUrl, expectedBaseDir ?? repoDir),
  ]);

  if (actualUrl !== null) {
    const resolvedActual = await resolveGitSourceThroughFs(actualUrl, repoDir);

    if (areResolvedGitSourcesEquivalent(resolvedActual, resolvedExpected)) {
      return { actualUrl, ok: true as const };
    }

    return {
      actualUrl,
      detail: formatOriginMismatchDetail(
        expectedUrl,
        resolvedExpected,
        actualUrl,
        resolvedActual
      ),
      ok: false as const,
    };
  }

  return {
    actualUrl,
    detail: formatOriginMismatchDetail(
      expectedUrl,
      resolvedExpected,
      null,
      null
    ),
    ok: false as const,
  };
};

/**
 * Validate requested area filters against `config` and return the matching repos.
 */
export const filterReposByArea = (
  config: HomeRepoConfig,
  areas?: readonly string[]
) => {
  const requested = areas ?? [];
  assertKnownAreas(config, requested);

  if (requested.length === 0) {
    return config.repos;
  }

  const areaSet = new Set(requested);

  return config.repos.filter(
    (repo) => repo.area !== undefined && areaSet.has(repo.area)
  );
};

/**
 * Validate an optional `--area` value against schema rules and existing config areas.
 */
export const validateOptionalAreaOption = (
  config: HomeRepoConfig,
  area?: string
) => {
  if (area === undefined || area === "") {
    return null;
  }

  const parsed = areaKeySchema.safeParse(area);

  if (!parsed.success) {
    throw new Error(
      `Invalid --area "${area}": ${parsed.error.issues[0]?.message ?? "invalid area name"}`
    );
  }

  const lower = area.toLowerCase();

  for (const repo of config.repos) {
    if (
      repo.area !== undefined &&
      repo.area.toLowerCase() === lower &&
      repo.area !== area
    ) {
      throw new Error(
        `Invalid --area "${area}": conflicts in case with existing area "${repo.area}"`
      );
    }
  }

  if (
    lower === "other" &&
    area !== "other" &&
    config.repos.some((repo) => repo.area === undefined)
  ) {
    throw new Error(
      `Invalid --area "${area}": conflicts in case with implicit default area "other"`
    );
  }

  return area;
};

/**
 * Collector callback for repeatable Commander string options.
 */
export const collectRepeatableOption = (value: string, previous: string[]) => [
  ...previous,
  value,
];

const POSITIVE_INT_RE = /^\d+$/u;

/**
 * Build a Commander option parser that accepts only strictly positive integers (and optional max).
 */
export const parsePositiveIntOption =
  (optionName: string, max?: number) => (rawValue: string) => {
    const trimmed = rawValue.trim();

    if (!POSITIVE_INT_RE.test(trimmed)) {
      throw new InvalidArgumentError(
        max === undefined
          ? `${optionName} must be a positive integer`
          : `${optionName} must be an integer between 1 and ${max}`
      );
    }

    const parsed = Number(trimmed);

    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      throw new InvalidArgumentError(
        max === undefined
          ? `${optionName} must be a positive integer`
          : `${optionName} must be an integer between 1 and ${max}`
      );
    }

    if (max !== undefined && parsed > max) {
      throw new InvalidArgumentError(
        `${optionName} must be an integer between 1 and ${max}`
      );
    }

    return parsed;
  };
