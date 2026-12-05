import type { Dirent } from "node:fs";
import {
  access,
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import YAML from "yaml";
import { z } from "zod";

import { resolveSafePath, toPosixPath } from "../utils/paths.ts";
import type { HomeRepoConfig } from "./config.ts";

export const SKILL_FILENAME = "SKILL.md";
export const MANAGED_COPY_MARKER = ".home-repo-managed";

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

export const discoverSkills = async (
  rootDir: string,
  config: HomeRepoConfig
) => {
  const sourceDir = resolveSafePath(rootDir, config.skills.source);

  let entries: Dirent[];

  try {
    entries = await readdir(sourceDir, { withFileTypes: true });
  } catch {
    const empty: DiscoveredSkill[] = [];

    return empty;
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
  config: HomeRepoConfig
) => {
  const skills = await discoverSkills(rootDir, config);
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

const isManagedCopyDir = async (entryPath: string) => {
  try {
    const stat = await lstat(entryPath);

    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      return false;
    }

    return await existsPath(path.join(entryPath, MANAGED_COPY_MARKER));
  } catch {
    return false;
  }
};

const inspectSingleTarget = async (
  skill: DiscoveredSkill,
  targetDir: string,
  sourceDir: string,
  mode: "symlink" | "copy"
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

    if (await isManagedCopyDir(destPath)) {
      return "synced" satisfies SkillTargetState;
    }

    return "conflict" satisfies SkillTargetState;
  } catch {
    return "missing" satisfies SkillTargetState;
  }
};

export const listSkillsWithStatus = async (
  rootDir: string,
  config: HomeRepoConfig
) => {
  const skills = await discoverSkills(rootDir, config);
  const sourceDir = resolveSafePath(rootDir, config.skills.source);

  return await Promise.all(
    skills.map(async (skill) => {
      const targets = await Promise.all(
        config.skills.targets.map(async (targetRel) => {
          const targetDir = resolveSafePath(rootDir, targetRel);

          const state = await inspectSingleTarget(
            skill,
            targetDir,
            sourceDir,
            config.skills.mode
          );

          return {
            state,
            target: toPosixPath(targetRel),
          } satisfies SkillTargetLinkState;
        })
      );

      return {
        targets,
        description: skill.description ?? "",
        dirName: skill.dirName,
        errors: skill.errors,
        name: skill.name ?? skill.dirName,
        valid: skill.hasSkillMd && skill.errors.length === 0,
      } satisfies SkillListItem;
    })
  );
};

export interface SyncSkillsOptions {
  dryRun?: boolean;
  prune?: boolean;
}

const syncSkillToTarget = async (
  skill: DiscoveredSkill,
  targetRel: string,
  targetDir: string,
  sourceDir: string,
  mode: "symlink" | "copy",
  dryRun: boolean
) => {
  const destPath = path.join(targetDir, skill.dirName);
  const state = await inspectSingleTarget(skill, targetDir, sourceDir, mode);

  if (state === "conflict") {
    return {
      action: "skipped-conflict",
      detail: "destination exists and is not managed by home-repo",
      skill: skill.dirName,
      target: targetRel,
    } satisfies SkillSyncAction;
  }

  if (mode === "symlink") {
    if (state === "synced") {
      return {
        action: "unchanged",
        skill: skill.dirName,
        target: targetRel,
      } satisfies SkillSyncAction;
    }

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
  await rm(destPath, { force: true, recursive: true });
  await cp(skill.dirPath, destPath, { recursive: true });

  await writeFile(
    path.join(destPath, MANAGED_COPY_MARKER),
    "managed-by-home-repo\n",
    "utf-8"
  );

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

  const candidates = entries.filter((entry) => !validSkillDirs.has(entry.name));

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
  const sourceDir = resolveSafePath(rootDir, config.skills.source);
  const discovered = await discoverSkills(rootDir, config);
  const syncableSkills = discovered.filter((skill) => skill.hasSkillMd);
  const validSkillDirs = new Set(syncableSkills.map((s) => s.dirName));

  const perTargetResults = await Promise.all(
    config.skills.targets.map(async (targetRelRaw) => {
      const targetRel = toPosixPath(targetRelRaw);
      const targetDir = resolveSafePath(rootDir, targetRel);

      const syncResults = await Promise.all(
        syncableSkills.map(
          async (skill) =>
            await syncSkillToTarget(
              skill,
              targetRel,
              targetDir,
              sourceDir,
              config.skills.mode,
              dryRun
            )
        )
      );

      const pruned = prune
        ? await pruneStaleEntries(
            targetRel,
            targetDir,
            sourceDir,
            validSkillDirs,
            dryRun
          )
        : [];

      return [...syncResults, ...pruned];
    })
  );

  return perTargetResults.flat();
};
