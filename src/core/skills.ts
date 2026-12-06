import { createHash, randomBytes } from "node:crypto";
import type { Dirent } from "node:fs";
import { createReadStream } from "node:fs";
import {
  access,
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  stat as fsStat,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";

import YAML from "yaml";
import { z } from "zod/v4";

import { mapWithConcurrency } from "../utils/concurrency.ts";
import { enoentErrorSchema } from "../utils/fs.ts";
import {
  isInsideOrSameDir,
  resolveSafePath,
  toPosixPath,
} from "../utils/paths.ts";
import type { HomeRepoConfig } from "./config.ts";
import {
  DEFAULT_SKILLS_SOURCE_DIR,
  resolveDefaultConcurrency,
} from "./config.ts";

export const SKILL_FILENAME = "SKILL.md";
export const MANAGED_COPY_MARKER = ".home-repo-managed";
const MANAGED_MARKER_HEADER = "managed-by-home-repo";
const DIGEST_PREFIX = "digest:";

const frontmatterSchema = z.object({
  description: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1).optional(),
});

export interface DiscoveredSkill {
  dirName: string;
  dirPath: string;
  hasSkillMd: boolean;
  name?: string;
  description?: string;
  errors: string[];
}

const SKIPPED_CONFLICT_ACTION = "skipped-conflict" as const;

const UNMANAGED_CONFLICT_DETAIL =
  "destination exists and is not managed by home-repo";

const MANAGED_SYMLINK_KIND = "managed-symlink" as const;

export const SKILL_SYNC_ACTIONS = [
  "linked",
  "copied",
  "unchanged",
  "pruned",
  SKIPPED_CONFLICT_ACTION,
  "skipped-invalid",
  "would-link",
  "would-copy",
  "would-prune",
] as const;

export type SkillSyncActionKind = (typeof SKILL_SYNC_ACTIONS)[number];

export interface SkillSyncAction {
  skill: string;
  target: string;
  action: SkillSyncActionKind;
  detail?: string;
}

export const SKILL_TARGET_STATES = [
  "synced",
  "missing",
  "outdated",
  "conflict",
] as const;

export type SkillTargetState = (typeof SKILL_TARGET_STATES)[number];

export interface SkillTargetLinkState {
  target: string;
  state: SkillTargetState;
}

export interface SkillListItem {
  dirName: string;
  name: string;
  description: string;
  valid: boolean;
  errors: string[];
  targets: SkillTargetLinkState[];
}

const existsPath = async (targetPath: string) => {
  try {
    await access(targetPath);

    return true;
  } catch {
    return false;
  }
};

const pathExistsLstat = async (targetPath: string) => {
  try {
    await lstat(targetPath);

    return true;
  } catch (error) {
    if (enoentErrorSchema.safeParse(error).success) {
      return false;
    }

    throw error;
  }
};

interface ParsedFrontmatter {
  name?: string;
  description?: string;
  error?: string;
}

const UTF8_BOM = "\uFEFF";

/**
 * Parse YAML frontmatter from a SKILL.md file.
 */
export const parseFrontmatter = (content: string) => {
  const normalized = content.startsWith(UTF8_BOM) ? content.slice(1) : content;

  const match =
    /^---[ \t]*\r?\n(?<body>[\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u.exec(
      normalized
    );

  if (match?.groups?.body === undefined || match.groups.body === "") {
    return {
      error: "Missing YAML frontmatter (--- ... ---)",
    } satisfies ParsedFrontmatter;
  }

  try {
    const raw: unknown = YAML.parse(match.groups.body);
    const parsed = frontmatterSchema.safeParse(raw ?? {});

    if (!parsed.success) {
      const details = parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join(", ");

      return {
        error: `Invalid frontmatter: ${details}`,
      } satisfies ParsedFrontmatter;
    }

    return {
      description: parsed.data.description,
      name: parsed.data.name,
    } satisfies ParsedFrontmatter;
  } catch (error) {
    return {
      error: `Failed to parse frontmatter YAML: ${error instanceof Error ? error.message : String(error)}`,
    } satisfies ParsedFrontmatter;
  }
};

/**
 * Parse and validate required YAML frontmatter fields (name and description) of a SKILL.md file.
 */
export const validateFrontmatter = (content: string) => {
  const fm = parseFrontmatter(content);
  const errors: string[] = [];

  if (fm.error !== undefined && fm.error !== "") {
    errors.push(fm.error);
  } else {
    if (fm.name === undefined || fm.name === "") {
      errors.push("Frontmatter is missing required field: name");
    }

    if (fm.description === undefined || fm.description === "") {
      errors.push("Frontmatter is missing required field: description");
    }
  }

  return {
    errors,
    description: fm.description,
    name: fm.name,
  };
};

export const discoverSkills = async (rootDir: string) => {
  const sourceDir = resolveSafePath(rootDir, DEFAULT_SKILLS_SOURCE_DIR);

  let entries: Dirent[];

  try {
    entries = await readdir(sourceDir, { withFileTypes: true });
  } catch (error) {
    const errCode =
      error instanceof Error && "code" in error ? error.code : undefined;

    if (errCode === "ENOENT") {
      const empty: DiscoveredSkill[] = [];

      return empty;
    }

    throw error;
  }

  const dirs = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .toSorted((a, b) => a.name.localeCompare(b.name));

  return await Promise.all(
    dirs.map(async (entry) => {
      const dirPath = path.join(sourceDir, entry.name);
      const skillMdPath = path.join(dirPath, SKILL_FILENAME);
      const errors: string[] = [];

      if (!(await existsPath(skillMdPath))) {
        errors.push(`Missing ${SKILL_FILENAME}`);

        return {
          dirPath,
          errors,
          dirName: entry.name,
          hasSkillMd: false,
        } satisfies DiscoveredSkill;
      }

      const content = await readFile(skillMdPath, "utf-8");
      const validated = validateFrontmatter(content);

      return {
        dirPath,
        description: validated.description,
        dirName: entry.name,
        errors: validated.errors,
        hasSkillMd: true,
        name: validated.name,
      } satisfies DiscoveredSkill;
    })
  );
};

export interface SkillValidationIssue {
  skill: string;
  message: string;
}

export const validateSkills = async (
  rootDir: string,
  _config?: HomeRepoConfig
) => {
  const skills = await discoverSkills(rootDir);
  const issues: SkillValidationIssue[] = [];
  const seenNames = new Map<string, string>();

  for (const skill of skills) {
    for (const err of skill.errors) {
      issues.push({ message: err, skill: skill.dirName });
    }

    if (skill.name !== undefined && skill.name !== "") {
      const existingDir = seenNames.get(skill.name);

      if (existingDir === undefined) {
        seenNames.set(skill.name, skill.dirName);
      } else {
        issues.push({
          message: `Duplicate skill name "${skill.name}" (also defined in "${existingDir}")`,
          skill: skill.dirName,
        });
      }
    }
  }

  return { issues, skills };
};

const isManagedSymlink = async (entryPath: string, sourceDir: string) => {
  try {
    const stat = await lstat(entryPath);

    if (!stat.isSymbolicLink()) {
      return { managed: false };
    }

    const linkTarget = await readlink(entryPath);

    if (path.isAbsolute(linkTarget)) {
      return { managed: false };
    }

    const resolvedTarget = path.resolve(path.dirname(entryPath), linkTarget);

    if (
      resolvedTarget === sourceDir ||
      !isInsideOrSameDir(resolvedTarget, sourceDir) ||
      path.dirname(resolvedTarget) !== sourceDir
    ) {
      return { managed: false, resolvedTarget };
    }

    try {
      const [realSource, realTarget] = await Promise.all([
        realpath(sourceDir),
        realpath(entryPath),
      ]);

      const insideRealSource =
        realTarget !== realSource && isInsideOrSameDir(realTarget, realSource);

      return { managed: insideRealSource, resolvedTarget };
    } catch (error) {
      if (enoentErrorSchema.safeParse(error).success) {
        return { managed: true, resolvedTarget };
      }

      return { managed: false, resolvedTarget };
    }
  } catch {
    return { managed: false };
  }
};

type SkillTreeNode =
  | { kind: "dir"; rel: string; children: SkillTreeNode[] }
  | { kind: "symlink"; rel: string; linkTarget: string }
  | { kind: "special"; rel: string }
  | {
      kind: "file";
      rel: string;
      digest: string;
      size: number;
      execMask: number;
    };

const getPosixExecuteMask = (mode: number) => {
  const perms = mode % 0o1000;
  const owner = Math.floor(perms / 0o100) % 2;
  const group = Math.floor(perms / 0o10) % 2;
  const other = perms % 2;

  return owner * 4 + group * 2 + other;
};

const MAX_CONCURRENT_FILE_HASHES = 16;
let activeFileHashes = 0;
const fileHashWaiters: (() => void)[] = [];

const acquireFileHashSlot = async () => {
  if (activeFileHashes < MAX_CONCURRENT_FILE_HASHES) {
    activeFileHashes += 1;

    return;
  }

  const deferred = Promise.withResolvers<boolean>();

  fileHashWaiters.push(() => {
    deferred.resolve(true);
  });

  await deferred.promise;
};

const releaseFileHashSlot = () => {
  const waiter = fileHashWaiters.shift();

  if (waiter !== undefined) {
    waiter();

    return;
  }

  activeFileHashes -= 1;
};

const hashFileStreaming = async (filePath: string) => {
  await acquireFileHashSlot();

  try {
    const hash = createHash("sha256");
    await pipeline(createReadStream(filePath), hash);

    return hash.digest("hex");
  } finally {
    releaseFileHashSlot();
  }
};

const collectSkillTree = async (
  rootDir: string,
  currentDir: string
): Promise<SkillTreeNode[]> => {
  const rawEntries = await readdir(currentDir, { withFileTypes: true });
  const entries = rawEntries.toSorted((a, b) => a.name.localeCompare(b.name));

  const nodes = await mapWithConcurrency(
    entries,
    MAX_CONCURRENT_FILE_HASHES,
    async (entry) => {
      const fullPath = path.join(currentDir, entry.name);
      const rel = toPosixPath(path.relative(rootDir, fullPath));

      if (rel === MANAGED_COPY_MARKER) {
        return null;
      }

      const stat = await lstat(fullPath);

      if (stat.isSymbolicLink()) {
        return {
          rel,
          kind: "symlink",
          linkTarget: await readlink(fullPath),
        } satisfies SkillTreeNode;
      }

      if (stat.isDirectory()) {
        return {
          rel,
          children: await collectSkillTree(rootDir, fullPath),
          kind: "dir",
        } satisfies SkillTreeNode;
      }

      if (stat.isFile()) {
        const digest = await hashFileStreaming(fullPath);

        const execMask =
          process.platform === "win32" ? 0 : getPosixExecuteMask(stat.mode);

        return {
          digest,
          execMask,
          rel,
          kind: "file",
          size: stat.size,
        } satisfies SkillTreeNode;
      }

      return {
        kind: "special",
        rel,
      } satisfies SkillTreeNode;
    }
  );

  const result: SkillTreeNode[] = [];

  for (const node of nodes) {
    if (node !== null) {
      result.push(node);
    }
  }

  return result;
};

const feedSkillTreeHash = (
  hash: ReturnType<typeof createHash>,
  nodes: readonly SkillTreeNode[]
) => {
  for (const node of nodes) {
    if (node.kind === "dir") {
      hash.update(`dir:${node.rel}\n`);
      feedSkillTreeHash(hash, node.children);
    } else if (node.kind === "symlink") {
      hash.update(`symlink:${node.rel}:${node.linkTarget}\n`);
    } else if (node.kind === "special") {
      hash.update(`special:${node.rel}\n`);
    } else {
      hash.update(
        `file:${node.rel}:${node.execMask}:${node.size}:${node.digest}\n`
      );
    }
  }
};

const computeSkillDirDigest = async (dirPath: string) => {
  const tree = await collectSkillTree(dirPath, dirPath);
  const hash = createHash("sha256");
  feedSkillTreeHash(hash, tree);

  return hash.digest("hex");
};

const formatManagedCopyMarker = (digest: string) =>
  `${MANAGED_MARKER_HEADER}\n${DIGEST_PREFIX}${digest}\n`;

const readManagedCopyMarker = async (entryPath: string) => {
  try {
    const stat = await lstat(entryPath);

    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      return { managed: false };
    }

    const raw = await readFile(
      path.join(entryPath, MANAGED_COPY_MARKER),
      "utf-8"
    );

    const lines = raw
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean);

    if (lines[0] !== MANAGED_MARKER_HEADER) {
      return { managed: false };
    }

    const digestLine = lines.find((line) => line.startsWith(DIGEST_PREFIX));

    const digest =
      digestLine === undefined
        ? undefined
        : digestLine.slice(DIGEST_PREFIX.length);

    return { digest, managed: true };
  } catch {
    return { managed: false };
  }
};

const isManagedCopyDir = async (entryPath: string) => {
  const marker = await readManagedCopyMarker(entryPath);

  return marker.managed;
};

type InspectedSkillTarget =
  | { kind: "missing" }
  | { kind: "conflict" }
  | { kind: typeof MANAGED_SYMLINK_KIND; resolvedTarget: string }
  | { kind: "managed-copy"; digest?: string };

const inspectDestinationEntry = async (destPath: string, sourceDir: string) => {
  let stat: Awaited<ReturnType<typeof lstat>>;

  try {
    stat = await lstat(destPath);
  } catch (error) {
    if (enoentErrorSchema.safeParse(error).success) {
      return { kind: "missing" } satisfies InspectedSkillTarget;
    }

    throw error;
  }

  if (stat.isSymbolicLink()) {
    const check = await isManagedSymlink(destPath, sourceDir);

    if (!check.managed || check.resolvedTarget === undefined) {
      return { kind: "conflict" } satisfies InspectedSkillTarget;
    }

    return {
      kind: MANAGED_SYMLINK_KIND,
      resolvedTarget: check.resolvedTarget,
    } satisfies InspectedSkillTarget;
  }

  if (stat.isDirectory()) {
    const marker = await readManagedCopyMarker(destPath);

    if (!marker.managed) {
      return { kind: "conflict" } satisfies InspectedSkillTarget;
    }

    return {
      digest: marker.digest,
      kind: "managed-copy",
    } satisfies InspectedSkillTarget;
  }

  return { kind: "conflict" } satisfies InspectedSkillTarget;
};

const eexistErrorSchema = z.object({
  code: z.literal("EEXIST"),
});

const isManagedEntryForSkill = (
  inspected: InspectedSkillTarget,
  expectedSkillDir: string
) => {
  if (inspected.kind === "managed-copy") {
    return true;
  }

  return (
    inspected.kind === MANAGED_SYMLINK_KIND &&
    inspected.resolvedTarget === expectedSkillDir
  );
};

const inspectSingleTarget = async (
  skill: DiscoveredSkill,
  targetDir: string,
  sourceDir: string,
  mode: "symlink" | "copy",
  sourceDigest?: string
) => {
  const destPath = path.join(targetDir, skill.dirName);
  const inspected = await inspectDestinationEntry(destPath, sourceDir);

  if (inspected.kind === "missing") {
    return "missing" satisfies SkillTargetState;
  }

  if (!isManagedEntryForSkill(inspected, skill.dirPath)) {
    return "conflict" satisfies SkillTargetState;
  }

  if (mode === "symlink") {
    return (
      inspected.kind === MANAGED_SYMLINK_KIND ? "synced" : "outdated"
    ) satisfies SkillTargetState;
  }

  if (inspected.kind === MANAGED_SYMLINK_KIND) {
    return "outdated" satisfies SkillTargetState;
  }

  const expectedDigest =
    sourceDigest ?? (await computeSkillDirDigest(skill.dirPath));

  if (inspected.digest !== expectedDigest) {
    return "outdated" satisfies SkillTargetState;
  }

  const actualDigest = await computeSkillDirDigest(destPath);

  return (
    actualDigest === expectedDigest ? "synced" : "outdated"
  ) satisfies SkillTargetState;
};

export const listSkillsWithStatus = async (
  rootDir: string,
  config: HomeRepoConfig
) => {
  const { issues, skills } = await validateSkills(rootDir, config);
  const sourceDir = resolveSafePath(rootDir, DEFAULT_SKILLS_SOURCE_DIR);
  const issuesByDir = new Map<string, string[]>();

  for (const issue of issues) {
    const list = issuesByDir.get(issue.skill) ?? [];
    list.push(issue.message);
    issuesByDir.set(issue.skill, list);
  }

  return await mapWithConcurrency(
    skills,
    resolveDefaultConcurrency(),
    async (skill) => {
      const sourceDigest =
        config.skills.mode === "copy"
          ? await computeSkillDirDigest(skill.dirPath)
          : undefined;

      const targets = await Promise.all(
        config.skills.targets.map(async (targetRel) => {
          const targetDir = resolveSafePath(rootDir, targetRel);

          const state = await inspectSingleTarget(
            skill,
            targetDir,
            sourceDir,
            config.skills.mode,
            sourceDigest
          );

          return {
            state,
            target: toPosixPath(targetRel),
          } satisfies SkillTargetLinkState;
        })
      );

      const skillIssues = issuesByDir.get(skill.dirName) ?? skill.errors;

      return {
        targets,
        description: skill.description ?? "",
        dirName: skill.dirName,
        errors: skillIssues,
        name: skill.name ?? skill.dirName,
        valid: skill.hasSkillMd && skillIssues.length === 0,
      } satisfies SkillListItem;
    }
  );
};

export interface SyncSkillsOptions {
  dryRun?: boolean;
  prune?: boolean;
}

const publishExclusiveSymlink = async (
  relativeLink: string,
  destPath: string
) => {
  try {
    await symlink(relativeLink, destPath, "dir");

    return true;
  } catch (error) {
    if (eexistErrorSchema.safeParse(error).success) {
      return false;
    }

    throw error;
  }
};

const replaceManagedCopyWithSymlink = async (
  relativeLink: string,
  destPath: string,
  targetDir: string,
  sourceDir: string,
  expectedSkillDir: string
) => {
  const current = await inspectDestinationEntry(destPath, sourceDir);

  if (current.kind === "missing") {
    return await publishExclusiveSymlink(relativeLink, destPath);
  }

  if (
    !isManagedEntryForSkill(current, expectedSkillDir) ||
    current.kind === MANAGED_SYMLINK_KIND
  ) {
    return (
      current.kind === MANAGED_SYMLINK_KIND &&
      isManagedEntryForSkill(current, expectedSkillDir)
    );
  }

  const backupPath = path.join(
    targetDir,
    `.home-repo-skill-bak-${randomBytes(6).toString("hex")}`
  );

  await rename(destPath, backupPath);

  try {
    const published = await publishExclusiveSymlink(relativeLink, destPath);

    if (!published) {
      return false;
    }
  } catch (error) {
    await restoreBackedUpEntrySafely(backupPath, destPath, false);
    throw error;
  }

  await rm(backupPath, { force: true, recursive: true });

  return true;
};

const conflictSwapErrorSchema = z.object({
  code: z.enum(["EEXIST", "ENOTDIR", "ENOTEMPTY", "EISDIR"]),
});

const restoreBackedUpEntrySafely = async (
  backupPath: string,
  destPath: string,
  wasSymlink: boolean
) => {
  if (await pathExistsLstat(destPath)) {
    return false;
  }

  if (wasSymlink) {
    const linkTarget = await readlink(backupPath);
    const restored = await publishExclusiveSymlink(linkTarget, destPath);

    if (restored) {
      await rm(backupPath, { force: true, recursive: true });
    }

    return restored;
  }

  try {
    await rename(backupPath, destPath);

    return true;
  } catch (restoreError) {
    if (conflictSwapErrorSchema.safeParse(restoreError).success) {
      return false;
    }

    throw restoreError;
  }
};

const applyPosixMode = async (targetPath: string, mode: number) => {
  if (process.platform === "win32") {
    return;
  }

  await chmod(targetPath, mode % 0o1000);
};

interface CopyTreeState {
  failed: boolean;
  firstError?: Error;
}

const recordCopyError = (state: CopyTreeState, error: Error) => {
  if (!state.failed) {
    state.failed = true;
    state.firstError = error;
  }
};

const copyEntryBounded = async (
  sourceRoot: string,
  srcPath: string,
  dstPath: string,
  state: CopyTreeState
) => {
  const rel = toPosixPath(path.relative(sourceRoot, srcPath));

  if (rel === MANAGED_COPY_MARKER) {
    return;
  }

  const entryStat = await lstat(srcPath);

  if (entryStat.isSymbolicLink()) {
    const linkTarget = await readlink(srcPath);
    await symlink(linkTarget, dstPath);

    return;
  }

  if (entryStat.isDirectory()) {
    await mkdir(dstPath, { mode: 0o700 });
    await copyTreeBounded(sourceRoot, srcPath, dstPath, state);

    if (!state.failed) {
      await applyPosixMode(dstPath, entryStat.mode);
    }

    return;
  }

  if (entryStat.isFile()) {
    await acquireFileHashSlot();

    try {
      await copyFile(srcPath, dstPath);
      await applyPosixMode(dstPath, entryStat.mode);
    } finally {
      releaseFileHashSlot();
    }

    return;
  }

  throw new Error(`Unsupported file type in skill directory: ${rel}`);
};

const copyTreeBounded = async (
  sourceRoot: string,
  currentSource: string,
  currentDest: string,
  state: CopyTreeState
) => {
  if (state.failed) {
    return;
  }

  let entries: Dirent[];

  try {
    entries = await readdir(currentSource, { withFileTypes: true });
  } catch (error) {
    recordCopyError(
      state,
      error instanceof Error ? error : new Error(String(error))
    );

    return;
  }

  await mapWithConcurrency(
    entries,
    MAX_CONCURRENT_FILE_HASHES,
    async (entry) => {
      if (state.failed) {
        return;
      }

      try {
        await copyEntryBounded(
          sourceRoot,
          path.join(currentSource, entry.name),
          path.join(currentDest, entry.name),
          state
        );
      } catch (error) {
        recordCopyError(
          state,
          error instanceof Error ? error : new Error(String(error))
        );
      }
    }
  );
};

const copySkillTreeToStaging = async (
  sourceRoot: string,
  stagingPath: string
) => {
  const state: CopyTreeState = { failed: false };
  await copyTreeBounded(sourceRoot, sourceRoot, stagingPath, state);

  if (state.failed) {
    throw state.firstError ?? new Error("Failed to copy skill directory");
  }
};

const removeDirIfEmpty = async (dirPath: string) => {
  try {
    await rmdir(dirPath);
  } catch {
    return false;
  }

  return true;
};

const publishStagedDirExclusively = async (
  stagingPath: string,
  destPath: string
) => {
  try {
    await mkdir(destPath, { mode: 0o700 });
  } catch (error) {
    if (eexistErrorSchema.safeParse(error).success) {
      return false;
    }

    throw error;
  }

  try {
    await rename(stagingPath, destPath);

    return true;
  } catch (error) {
    await removeDirIfEmpty(destPath);

    if (conflictSwapErrorSchema.safeParse(error).success) {
      return false;
    }

    throw error;
  }
};

const replaceManagedPathWithStagedCopy = async (
  stagingPath: string,
  destPath: string,
  targetDir: string,
  sourceDir: string,
  expectedSkillDir: string
) => {
  const current = await inspectDestinationEntry(destPath, sourceDir);

  if (current.kind === "missing") {
    return await publishStagedDirExclusively(stagingPath, destPath);
  }

  if (!isManagedEntryForSkill(current, expectedSkillDir)) {
    return false;
  }

  const backupPath = path.join(
    targetDir,
    `.home-repo-skill-bak-${randomBytes(6).toString("hex")}`
  );

  await rename(destPath, backupPath);

  try {
    const published = await publishStagedDirExclusively(stagingPath, destPath);

    if (!published) {
      return false;
    }
  } catch (error) {
    const restored = await restoreBackedUpEntrySafely(
      backupPath,
      destPath,
      current.kind === MANAGED_SYMLINK_KIND
    );

    if (!restored || conflictSwapErrorSchema.safeParse(error).success) {
      return false;
    }

    throw error;
  }

  await rm(backupPath, { force: true, recursive: true });

  return true;
};

const buildConflictAction = (skill: string, target: string) => {
  const action: SkillSyncAction = {
    skill,
    target,
    action: SKIPPED_CONFLICT_ACTION,
    detail: UNMANAGED_CONFLICT_DETAIL,
  };

  return action;
};

const syncSkillToTarget = async (
  skill: DiscoveredSkill,
  targetRel: string,
  targetDir: string,
  sourceDir: string,
  mode: "symlink" | "copy",
  dryRun: boolean,
  sourceDigest?: string
) => {
  const destPath = path.join(targetDir, skill.dirName);

  const state = await inspectSingleTarget(
    skill,
    targetDir,
    sourceDir,
    mode,
    sourceDigest
  );

  if (state === "conflict") {
    return buildConflictAction(skill.dirName, targetRel);
  }

  if (state === "synced") {
    return {
      action: "unchanged",
      skill: skill.dirName,
      target: targetRel,
    } satisfies SkillSyncAction;
  }

  if (mode === "symlink") {
    if (dryRun) {
      return {
        action: "would-link",
        skill: skill.dirName,
        target: targetRel,
      } satisfies SkillSyncAction;
    }

    await mkdir(targetDir, { recursive: true });
    const relativeLink = path.relative(targetDir, skill.dirPath);

    const published =
      state === "missing"
        ? await publishExclusiveSymlink(relativeLink, destPath)
        : await replaceManagedCopyWithSymlink(
            relativeLink,
            destPath,
            targetDir,
            sourceDir,
            skill.dirPath
          );

    if (!published) {
      return buildConflictAction(skill.dirName, targetRel);
    }

    return {
      action: "linked",
      skill: skill.dirName,
      target: targetRel,
    } satisfies SkillSyncAction;
  }

  if (dryRun) {
    return {
      action: "would-copy",
      skill: skill.dirName,
      target: targetRel,
    } satisfies SkillSyncAction;
  }

  await mkdir(targetDir, { recursive: true });

  const digest = sourceDigest ?? (await computeSkillDirDigest(skill.dirPath));
  const markerContent = formatManagedCopyMarker(digest);

  const sourceRootStat = await fsStat(skill.dirPath);

  const stagingPath = path.join(
    targetDir,
    `.home-repo-skill-tmp-${randomBytes(6).toString("hex")}`
  );

  try {
    await mkdir(stagingPath, { mode: 0o700 });
    await copySkillTreeToStaging(skill.dirPath, stagingPath);

    await writeFile(
      path.join(stagingPath, MANAGED_COPY_MARKER),
      markerContent,
      "utf-8"
    );

    await applyPosixMode(stagingPath, sourceRootStat.mode);

    const published =
      state === "missing"
        ? await publishStagedDirExclusively(stagingPath, destPath)
        : await replaceManagedPathWithStagedCopy(
            stagingPath,
            destPath,
            targetDir,
            sourceDir,
            skill.dirPath
          );

    if (!published) {
      await rm(stagingPath, { force: true, recursive: true });

      return buildConflictAction(skill.dirName, targetRel);
    }
  } catch (error) {
    await rm(stagingPath, { force: true, recursive: true });
    throw error;
  }

  return {
    action: "copied",
    skill: skill.dirName,
    target: targetRel,
  } satisfies SkillSyncAction;
};

const pruneStaleEntries = async (
  targetRel: string,
  targetDir: string,
  sourceDir: string,
  validSkillDirs: ReadonlySet<string>,
  dryRun: boolean
) => {
  let entries: Dirent[];

  try {
    entries = await readdir(targetDir, { withFileTypes: true });
  } catch {
    const empty: SkillSyncAction[] = [];

    return empty;
  }

  const candidates = entries.filter(
    (entry) =>
      !validSkillDirs.has(entry.name) &&
      !entry.name.startsWith(".home-repo-skill-")
  );

  const results = await Promise.all(
    candidates.map(async (entry) => {
      const entryPath = path.join(targetDir, entry.name);
      const sym = await isManagedSymlink(entryPath, sourceDir);
      const copied = sym.managed ? false : await isManagedCopyDir(entryPath);

      if (!sym.managed && !copied) {
        return null;
      }

      if (dryRun) {
        const action: SkillSyncAction = {
          action: "would-prune",
          skill: entry.name,
          target: targetRel,
        };

        return action;
      }

      await rm(entryPath, { force: true, recursive: true });

      const action: SkillSyncAction = {
        action: "pruned",
        skill: entry.name,
        target: targetRel,
      };

      return action;
    })
  );

  const pruned: SkillSyncAction[] = [];

  for (const item of results) {
    if (item !== null) {
      pruned.push(item);
    }
  }

  return pruned;
};

export const syncSkills = async (
  rootDir: string,
  config: HomeRepoConfig,
  options: SyncSkillsOptions = {}
) => {
  const dryRun = Boolean(options.dryRun);
  const prune = Boolean(options.prune);
  const sourceDir = resolveSafePath(rootDir, DEFAULT_SKILLS_SOURCE_DIR);
  const { issues, skills: discovered } = await validateSkills(rootDir, config);
  const presentSkillDirs = new Set(discovered.map((s) => s.dirName));
  const issuesByDir = new Map<string, string[]>();

  for (const issue of issues) {
    const list = issuesByDir.get(issue.skill) ?? [];
    list.push(issue.message);
    issuesByDir.set(issue.skill, list);
  }

  const validDigests = new Map<string, string>();

  if (config.skills.mode === "copy") {
    const validSkills = discovered.filter(
      (skill) =>
        skill.hasSkillMd && (issuesByDir.get(skill.dirName) ?? []).length === 0
    );

    const entries = await mapWithConcurrency(
      validSkills,
      resolveDefaultConcurrency(),
      async (skill) => ({
        digest: await computeSkillDirDigest(skill.dirPath),
        dirName: skill.dirName,
      })
    );

    for (const entry of entries) {
      validDigests.set(entry.dirName, entry.digest);
    }
  }

  const perTargetResults = await Promise.all(
    config.skills.targets.map(async (targetRelRaw) => {
      const targetRel = toPosixPath(targetRelRaw);
      const targetDir = resolveSafePath(rootDir, targetRel);

      const syncResults = await mapWithConcurrency(
        discovered,
        resolveDefaultConcurrency(),
        async (skill) => {
          const dirIssues = issuesByDir.get(skill.dirName) ?? [];

          if (!skill.hasSkillMd || dirIssues.length > 0) {
            return {
              action: "skipped-invalid",
              detail: dirIssues.join("; ") || `Missing ${SKILL_FILENAME}`,
              skill: skill.dirName,
              target: targetRel,
            } satisfies SkillSyncAction;
          }

          return await syncSkillToTarget(
            skill,
            targetRel,
            targetDir,
            sourceDir,
            config.skills.mode,
            dryRun,
            validDigests.get(skill.dirName)
          );
        }
      );

      const pruned = prune
        ? await pruneStaleEntries(
            targetRel,
            targetDir,
            sourceDir,
            presentSkillDirs,
            dryRun
          )
        : [];

      return [...syncResults, ...pruned];
    })
  );

  return perTargetResults.flat();
};
