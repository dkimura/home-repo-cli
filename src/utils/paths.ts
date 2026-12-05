import { access } from "node:fs/promises";
import path from "node:path";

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

/**
 * Check whether candidate is the same path as or inside boundaryDir.
 */
export const isInsideOrSameDir = (candidate: string, boundaryDir: string) => {
  const rel = path.relative(boundaryDir, candidate);

  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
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

  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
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

/**
 * Infer a repository name from a git URL or local path.
 */
export const inferRepoNameFromUrl = (url: string) => {
  const trimmed = stripTrailingChar(url.trim(), "/");
  const withoutGit = trimmed.endsWith(".git") ? trimmed.slice(0, -4) : trimmed;
  const parts = withoutGit.split(/[/:]/u).filter(Boolean);
  const last = parts.at(-1);

  if (last === undefined || last === "") {
    throw new Error(`Could not infer repository name from URL: "${url}"`);
  }

  return last;
};
