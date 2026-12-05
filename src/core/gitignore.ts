import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  stripLeadingChar,
  stripTrailingChar,
  toPosixPath,
} from "../utils/paths.ts";
import type { HomeRepoConfig } from "./config.ts";

export const GITIGNORE_START_MARKER = "# home-repo:start";
export const GITIGNORE_END_MARKER = "# home-repo:end";

const normalizeDirPattern = (dir: string) => {
  const posix = stripTrailingChar(stripLeadingChar(toPosixPath(dir), "/"), "/");

  return `${posix}/`;
};

const countMarkerOccurrences = (text: string, marker: string) =>
  text.split(marker).length - 1;

export const renderGitignoreBlock = (config: HomeRepoConfig) => {
  const patterns = [normalizeDirPattern(config.settings.reposDir)];

  if (config.skills.gitignoreTargets) {
    for (const target of config.skills.targets) {
      patterns.push(normalizeDirPattern(target));
    }
  }

  const entries = new Set<string>(patterns);

  return [GITIGNORE_START_MARKER, ...entries, GITIGNORE_END_MARKER].join("\n");
};

export const updateGitignoreContent = (
  existing: string | null,
  block: string
) => {
  if (existing === null || existing.trim() === "") {
    return `${block}\n`;
  }

  const startCount = countMarkerOccurrences(existing, GITIGNORE_START_MARKER);
  const endCount = countMarkerOccurrences(existing, GITIGNORE_END_MARKER);

  if (startCount === 0 && endCount === 0) {
    const trimmedEnd = stripTrailingChar(existing, "\n");

    return `${trimmedEnd}\n\n${block}\n`;
  }

  const startIdx = existing.indexOf(GITIGNORE_START_MARKER);
  const endIdx = existing.indexOf(GITIGNORE_END_MARKER);

  if (startCount !== 1 || endCount !== 1 || endIdx <= startIdx) {
    throw new Error(
      `Malformed .gitignore markers: expected exactly one "${GITIGNORE_START_MARKER}" before "${GITIGNORE_END_MARKER}".`
    );
  }

  const before = existing.slice(0, startIdx);
  const after = existing.slice(endIdx + GITIGNORE_END_MARKER.length);
  const merged = `${before}${block}${after}`;

  return merged.endsWith("\n") ? merged : `${merged}\n`;
};

export interface GitignoreSyncResult {
  filePath: string;
  changed: boolean;
  created: boolean;
}

export const syncGitignore = async (
  rootDir: string,
  config: HomeRepoConfig,
  dryRun = false
) => {
  const filePath = path.join(rootDir, ".gitignore");
  let existing: string | null = null;

  try {
    existing = await readFile(filePath, "utf-8");
  } catch {
    existing = null;
  }

  const block = renderGitignoreBlock(config);
  const nextContent = updateGitignoreContent(existing, block);
  const changed = existing !== nextContent;

  if (changed && !dryRun) {
    await writeFile(filePath, nextContent, "utf-8");
  }

  return {
    changed,
    filePath,
    created: existing === null,
  } satisfies GitignoreSyncResult;
};
