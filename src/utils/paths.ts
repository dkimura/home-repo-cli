import { access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const CONFIG_FILENAME = "home-repo.yaml";

/**
 * Strip all trailing occurrences of a single character in O(n) without regex backtracking.
 */
export const stripTrailingChar = (value: string, char: string) => {
  let end = value.length;

  while (end > 0 && value[end - 1] === char) {
    end -= 1;
  }

  return value.slice(0, end);
};

/**
 * Strip all leading occurrences of a single character in O(n) without regex backtracking.
 */
export const stripLeadingChar = (value: string, char: string) => {
  let start = 0;

  while (start < value.length && value[start] === char) {
    start += 1;
  }

  return value.slice(start);
};

/**
 * Convert a path to POSIX separators (for Markdown links and .gitignore entries).
 */
export const toPosixPath = (p: string) => p.split(path.sep).join("/");

/**
 * Normalize a relative path to canonical POSIX form without trailing slashes.
 */
export const normalizeRelativePosixPath = (relativePath: string) =>
  stripTrailingChar(path.posix.normalize(toPosixPath(relativePath)), "/");

/**
 * Validate that a relative path does not escape its base directory.
 */
export const isSafeRelativePath = (relativePath: string) => {
  if (!relativePath || path.isAbsolute(relativePath)) {
    return false;
  }

  const normalized = path.posix.normalize(toPosixPath(relativePath));

  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../")
  ) {
    return false;
  }

  return true;
};

const isRelativeInsideBoundary = (rel: string) =>
  rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);

/**
 * Check whether candidate is the same path as or inside boundaryDir.
 */
export const isInsideOrSameDir = (candidate: string, boundaryDir: string) => {
  const rel = path.relative(boundaryDir, candidate);

  return rel === "" || isRelativeInsideBoundary(rel);
};

/**
 * Resolve a relative path under baseDir and ensure the result stays inside baseDir.
 */
export const resolveSafePath = (baseDir: string, relativePath: string) => {
  if (!isSafeRelativePath(relativePath)) {
    throw new Error(`Unsafe relative path: "${relativePath}"`);
  }

  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, relativePath);
  const rel = path.relative(resolvedBase, resolvedTarget);

  if (rel === "" || !isRelativeInsideBoundary(rel)) {
    throw new Error(
      `Path "${relativePath}" escapes base directory "${baseDir}"`
    );
  }

  return resolvedTarget;
};

const collectAncestorDirs = (startDir: string) => {
  const dirs: string[] = [];
  let current = path.resolve(startDir);

  while (true) {
    dirs.push(current);
    const parent = path.dirname(current);

    if (parent === current) {
      break;
    }

    current = parent;
  }

  return dirs;
};

/**
 * Walk upward from startDir to find the directory containing home-repo.yaml.
 */
export const findHomeRepoRoot = async (startDir: string = process.cwd()) => {
  const ancestors = collectAncestorDirs(startDir);

  const checks = await Promise.all(
    ancestors.map(async (dir) => {
      try {
        await access(path.join(dir, CONFIG_FILENAME));

        return dir;
      } catch {
        return null;
      }
    })
  );

  return checks.find((dir): dir is string => dir !== null) ?? null;
};

const extractRepoPathForName = (rawUrl: string) => {
  const trimmed = rawUrl.trim();

  if (trimmed.includes("://")) {
    try {
      const parsed = new URL(trimmed);

      return parsed.protocol === "file:"
        ? fileURLToPath(parsed)
        : parsed.pathname;
    } catch {
      return trimmed;
    }
  }

  return trimmed;
};

/**
 * Infer a repository name from a git URL or local path.
 */
export const inferRepoNameFromUrl = (url: string) => {
  const extracted = extractRepoPathForName(url);
  const trimmed = stripTrailingChar(extracted, "/");
  const withoutGit = trimmed.endsWith(".git") ? trimmed.slice(0, -4) : trimmed;
  const parts = withoutGit.split(/[/:\\]/u).filter(Boolean);
  const last = parts.at(-1);

  if (last === undefined || last === "") {
    throw new Error(
      `Could not infer repository name from URL: "${redactGitUrl(url)}"`
    );
  }

  return last;
};

const DEFAULT_PROTOCOL_PORTS = new Map<string, string>([
  ["git:", "9418"],
  ["http:", "80"],
  ["https:", "443"],
  ["ssh:", "22"],
]);

const stripDotGitSuffix = (repoPath: string) =>
  repoPath.endsWith(".git") ? repoPath.slice(0, -4) : repoPath;

const normalizeSchemeGitUrl = (trimmed: string) => {
  try {
    const parsed = new URL(trimmed);

    if (parsed.protocol === "file:") {
      const fsPath = path.resolve(fileURLToPath(parsed));

      return `local:${toPosixPath(stripTrailingChar(fsPath, "/"))}`;
    }

    const defaultPort = DEFAULT_PROTOCOL_PORTS.get(parsed.protocol);

    if (defaultPort === undefined || parsed.hostname === "") {
      return null;
    }

    const host = parsed.hostname.toLowerCase();

    const portSuffix =
      parsed.port !== "" && parsed.port !== defaultPort
        ? `:${parsed.port}`
        : "";

    const rawPath = stripLeadingChar(
      stripTrailingChar(parsed.pathname, "/"),
      "/"
    );

    const cleanPath = stripDotGitSuffix(rawPath);

    if (cleanPath === "") {
      return null;
    }

    const queryAndHash = `${parsed.search}${parsed.hash}`;

    return `remote:${host}${portSuffix}/${cleanPath}${queryAndHash}`;
  } catch {
    return null;
  }
};

const normalizeScpGitUrl = (trimmed: string) => {
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../")
  ) {
    return null;
  }

  const colonIdx = trimmed.indexOf(":");

  if (colonIdx <= 1) {
    return null;
  }

  const hostPart = trimmed.slice(0, colonIdx);

  if (hostPart.includes("/")) {
    return null;
  }

  const atIdx = hostPart.lastIndexOf("@");

  const host = (
    atIdx === -1 ? hostPart : hostPart.slice(atIdx + 1)
  ).toLowerCase();

  if (host === "" || !/^[a-z0-9._-]+$/u.test(host)) {
    return null;
  }

  const afterColon = trimmed.slice(colonIdx + 1);
  const isAbsoluteSshPath = afterColon.startsWith("/");

  const rawPath = stripLeadingChar(stripTrailingChar(afterColon, "/"), "/");

  const cleanPath = stripDotGitSuffix(rawPath);

  if (cleanPath === "") {
    return null;
  }

  if (isAbsoluteSshPath) {
    return `scp-abs:${host}/${cleanPath}`;
  }

  return `remote:${host}/${cleanPath}`;
};

const isWindowsDrivePath = (value: string) => /^[a-zA-Z]:[/\\]/u.test(value);

const isScpLikeGitSource = (trimmed: string) => {
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    isWindowsDrivePath(trimmed)
  ) {
    return false;
  }

  const colonIdx = trimmed.indexOf(":");

  if (colonIdx <= 0) {
    return false;
  }

  if (colonIdx === 1 && trimmed.length === 2) {
    return false;
  }

  const beforeColon = trimmed.slice(0, colonIdx);

  return !/[/\\]/u.test(beforeColon);
};

/**
 * Check whether a git source string is a remote URL, SCP-style/insteadOf alias, or empty rather than a local filesystem path.
 */
export const isNonLocalGitSource = (rawUrl: string) =>
  rawUrl === "" || rawUrl.includes("://") || isScpLikeGitSource(rawUrl);

/**
 * Check whether a git source string is a relative local filesystem path (not remote, SCP alias, or absolute).
 */
export const isRelativeLocalGitSource = (rawUrl: string) => {
  if (isNonLocalGitSource(rawUrl)) {
    return false;
  }

  return !isWindowsDrivePath(rawUrl) && !path.isAbsolute(rawUrl);
};

/**
 * Resolve a relative local git repository source against baseDir; remote URLs, SCP-style aliases, and absolute paths are returned unchanged.
 */
export const resolveGitSourceUrl = (rawUrl: string, baseDir: string) => {
  if (!isRelativeLocalGitSource(rawUrl)) {
    return rawUrl;
  }

  return path.resolve(baseDir, rawUrl);
};

/**
 * Normalize a git remote URL or local path into a canonical comparison key.
 */
export const normalizeGitUrl = (rawUrl: string) => {
  const trimmed = rawUrl.trim();

  if (trimmed.includes("://")) {
    const normalized = normalizeSchemeGitUrl(trimmed);

    if (normalized !== null) {
      return normalized;
    }
  } else {
    const scp = normalizeScpGitUrl(trimmed);

    if (scp !== null) {
      return scp;
    }
  }

  const resolved = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.posix.normalize(toPosixPath(trimmed));

  return `local:${toPosixPath(stripTrailingChar(resolved, "/"))}`;
};

/**
 * Compare two git remote URLs or local paths for canonical equivalence.
 */
export const areGitUrlsEquivalent = (urlA: string, urlB: string) =>
  normalizeGitUrl(urlA) === normalizeGitUrl(urlB);

const fallbackRedactSchemeUrl = (trimmed: string) => {
  const schemeSepIdx = trimmed.indexOf("://");

  if (schemeSepIdx === -1) {
    return trimmed;
  }

  const authorityStart = schemeSepIdx + 3;
  const afterScheme = trimmed.slice(authorityStart);
  const delimOffset = afterScheme.search(/[/?#\s]/u);

  const authorityEnd =
    delimOffset === -1 ? trimmed.length : authorityStart + delimOffset;

  const authority = trimmed.slice(authorityStart, authorityEnd);
  const lastAtIdx = authority.lastIndexOf("@");

  const safeAuthority =
    lastAtIdx === -1 ? authority : authority.slice(lastAtIdx + 1);

  const rest = trimmed.slice(authorityEnd);
  const queryOrHashIdx = rest.search(/[?#]/u);
  const safeRest = queryOrHashIdx === -1 ? rest : rest.slice(0, queryOrHashIdx);

  return `${trimmed.slice(0, authorityStart)}${safeAuthority}${safeRest}`;
};

/**
 * Strip embedded credentials, query parameters, and fragments from a git URL for safe logging.
 */
export const redactGitUrl = (rawUrl: string) => {
  const trimmed = rawUrl.trim();

  if (!trimmed.includes("://")) {
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);

    if (!DEFAULT_PROTOCOL_PORTS.has(parsed.protocol)) {
      return fallbackRedactSchemeUrl(trimmed);
    }

    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";

    return parsed.toString();
  } catch {
    return fallbackRedactSchemeUrl(trimmed);
  }
};
