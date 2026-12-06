import { createHash, randomBytes } from "node:crypto";
import type { Dirent } from "node:fs";
import {
  access,
  constants,
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import YAML from "yaml";
import { z } from "zod/v4";

import { resolveSafePath, toPosixPath } from "../utils/paths.ts";
import type { HomeRepoConfig } from "./config.ts";
import { DEFAULT_SKILLS_SOURCE_DIR } from "./config.ts";

export const SKILL_FILENAME = "SKILL.md";
export const MANAGED_COPY_MARKER = ".home-repo-managed";
const MANAGED_MARKER_HEADER = "managed-by-home-repo";
const DIGEST_PREFIX = "digest:";

const frontmatterSchema = z.object({
  description: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
});

export interface DiscoveredSkill {
  dirName: string;
  dirPath: string;
  hasSkillMd: boolean;
  name?: string;
  description?: string;
  errors: string[];
}

export const SKILL_SYNC_ACTIONS = [
  "linked",
  "copied",
  "unchanged",
  "pruned",
  "skipped-conflict",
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

interface ParsedFrontmatter {
  name?: string;
  description?: string;
  error?: string;
}

/**
 * Parse YAML frontmatter from a SKILL.md file.
 */
export const parseFrontmatter = (content: string) => {
  const match = /^---\r?\n(?<body>[\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(content);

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
    const resolvedTarget = path.resolve(path.dirname(entryPath), linkTarget);
    const rel = path.relative(sourceDir, resolvedTarget);

    const insideSource =
      Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);

    return { managed: insideSource, resolvedTarget };
  } catch {
    return { managed: false };
  }
};

interface SkillTreeNode {
  rel: string;
  kind: "dir" | "file" | "symlink";
  content?: Buffer;
  executable?: boolean;
  linkTarget?: string;
  children?: SkillTreeNode[];
}

const isExecutableFile = async (filePath: string) => {
  try {
    await access(filePath, constants.X_OK);

    return true;
  } catch {
    return false;
  }
};

const collectSkillTree = async (
  rootDir: string,
  currentDir: string
): Promise<SkillTreeNode[]> => {
  const rawEntries = await readdir(currentDir, { withFileTypes: true });
  const entries = rawEntries.toSorted((a, b) => a.name.localeCompare(b.name));

  const nodes = await Promise.all(
    entries.map(async (entry) => {
      const fullPath = path.join(currentDir, entry.name);
      const rel = toPosixPath(path.relative(rootDir, fullPath));

      if (rel === MANAGED_COPY_MARKER) {
        return null;
      }

      const stat = await lstat(fullPath);

      if (stat.isSymbolicLink()) {
        const node: SkillTreeNode = {
          rel,
          kind: "symlink",
          linkTarget: await readlink(fullPath),
        };

        return node;
      }

      if (stat.isDirectory()) {
        const node: SkillTreeNode = {
          rel,
          children: await collectSkillTree(rootDir, fullPath),
          kind: "dir",
        };

        return node;
      }

      if (stat.isFile()) {
        const [content, executable] = await Promise.all([
          readFile(fullPath),
          isExecutableFile(fullPath),
        ]);

        const node: SkillTreeNode = {
          content,
          executable,
          rel,
          kind: "file",
        };

        return node;
      }

      return null;
    })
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
      feedSkillTreeHash(hash, node.children ?? []);
    } else if (node.kind === "symlink") {
      hash.update(`symlink:${node.rel}:${node.linkTarget ?? ""}\n`);
    } else {
      const content = node.content ?? Buffer.alloc(0);
      const execFlag = node.executable === true ? "x" : "-";
      hash.update(`file:${node.rel}:${execFlag}:${content.length}\n`);
      hash.update(content);
      hash.update("\n");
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

const inspectSingleTarget = async (
  skill: DiscoveredSkill,
  targetDir: string,
  sourceDir: string,
  mode: "symlink" | "copy",
  sourceDigest?: string
) => {
  const destPath = path.join(targetDir, skill.dirName);

  try {
    const stat = await lstat(destPath);

    if (mode === "symlink") {
      if (!stat.isSymbolicLink()) {
        return "conflict" satisfies SkillTargetState;
      }

      const check = await isManagedSymlink(destPath, sourceDir);

      if (!check.managed) {
        return "conflict" satisfies SkillTargetState;
      }

      return (
        check.resolvedTarget === skill.dirPath ? "synced" : "outdated"
      ) satisfies SkillTargetState;
    }

    const marker = await readManagedCopyMarker(destPath);

    if (!marker.managed) {
      return "conflict" satisfies SkillTargetState;
    }

    const expectedDigest =
      sourceDigest ?? (await computeSkillDirDigest(skill.dirPath));

    if (marker.digest !== expectedDigest) {
      return "outdated" satisfies SkillTargetState;
    }

    const actualDigest = await computeSkillDirDigest(destPath);

    return (
      actualDigest === expectedDigest ? "synced" : "outdated"
    ) satisfies SkillTargetState;
  } catch {
    return "missing" satisfies SkillTargetState;
  }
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

  return await Promise.all(
    skills.map(async (skill) => {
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
    })
  );
};

export interface SyncSkillsOptions {
  dryRun?: boolean;
  prune?: boolean;
}

const replaceDirectoryViaBackup = async (
  stagingPath: string,
  destPath: string,
  targetDir: string
) => {
  const hasExisting = await existsPath(destPath);

  if (!hasExisting) {
    await rename(stagingPath, destPath);

    return;
  }

  const backupPath = path.join(
    targetDir,
    `.home-repo-skill-bak-${randomBytes(6).toString("hex")}`
  );

  await rename(destPath, backupPath);

  try {
    await rename(stagingPath, destPath);
  } catch (error) {
    await rename(backupPath, destPath);
    throw error;
  }

  await rm(backupPath, { force: true, recursive: true });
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
    return {
      action: "skipped-conflict",
      detail: "destination exists and is not managed by home-repo",
      skill: skill.dirName,
      target: targetRel,
    } satisfies SkillSyncAction;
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

    if (state === "outdated") {
      await rm(destPath, { force: true });
    }

    const relativeLink = path.relative(targetDir, skill.dirPath);
    await symlink(relativeLink, destPath, "dir");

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

  const stagingPath = path.join(
    targetDir,
    `.home-repo-skill-tmp-${randomBytes(6).toString("hex")}`
  );

  try {
    await cp(skill.dirPath, stagingPath, {
      recursive: true,
      verbatimSymlinks: true,
    });

    await writeFile(
      path.join(stagingPath, MANAGED_COPY_MARKER),
      formatManagedCopyMarker(digest),
      "utf-8"
    );

    await replaceDirectoryViaBackup(stagingPath, destPath, targetDir);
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
    const digestTasks: Promise<{ digest: string; dirName: string }>[] = [];

    for (const skill of discovered) {
      if (
        skill.hasSkillMd &&
        (issuesByDir.get(skill.dirName) ?? []).length === 0
      ) {
        digestTasks.push(
          computeSkillDirDigest(skill.dirPath).then((digest) => ({
            digest,
            dirName: skill.dirName,
          }))
        );
      }
    }

    const entries = await Promise.all(digestTasks);

    for (const entry of entries) {
      validDigests.set(entry.dirName, entry.digest);
    }
  }

  const perTargetResults = await Promise.all(
    config.skills.targets.map(async (targetRelRaw) => {
      const targetRel = toPosixPath(targetRelRaw);
      const targetDir = resolveSafePath(rootDir, targetRel);

      const syncResults = await Promise.all(
        discovered.map(async (skill) => {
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
        })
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
