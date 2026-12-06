import { writeFile } from "node:fs/promises";
import path from "node:path";

import { readFileIfExists } from "../utils/fs.ts";
import { replaceMarkedBlock } from "../utils/markers.ts";
import { normalizeRelativePosixPath } from "../utils/paths.ts";
import type { HomeRepoConfig } from "./config.ts";

export const GITIGNORE_START_MARKER = "# home-repo:start";
export const GITIGNORE_END_MARKER = "# home-repo:end";

const normalizeDirPattern = (dir: string) =>
  `${normalizeRelativePosixPath(dir)}/`;

export const renderGitignoreBlock = (config: HomeRepoConfig) => {
  const patterns = [normalizeDirPattern(config.reposDir)];

  for (const target of config.skills.targets) {
    patterns.push(normalizeDirPattern(target));
  }

  const entries = new Set<string>(patterns);

  return [GITIGNORE_START_MARKER, ...entries, GITIGNORE_END_MARKER].join("\n");
};

export const updateGitignoreContent = (
  existing: string | null,
  block: string
) =>
  replaceMarkedBlock(existing, {
    block,
    endMarker: GITIGNORE_END_MARKER,
    errorLabel: ".gitignore",
    startMarker: GITIGNORE_START_MARKER,
  });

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
  const existing = await readFileIfExists(filePath);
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
