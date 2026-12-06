import { createHash, randomBytes } from "node:crypto";
import type { Dirent } from "node:fs";
import {
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import path from "node:path";

import { mapWithConcurrency } from "../utils/concurrency.ts";
import { enoentErrorSchema } from "../utils/fs.ts";
import {
  isInsideOrSameDir,
  isSafeRelativePath,
  normalizeRelativePosixPath,
  resolveSafePath,
  toPosixPath,
} from "../utils/paths.ts";
import type { HomeRepoConfig, RepoEntry } from "./config.ts";
import {
  assertKnownRepos,
  DEFAULT_SKILLS_SOURCE_DIR,
  getRepoRelativePath,
  resolveDefaultConcurrency,
} from "./config.ts";
import {
  MANAGED_COPY_MARKER,
  parseFrontmatter,
  SKILL_FILENAME,
  validateFrontmatter,
} from "./skills.ts";

export const DEFAULT_SKILL_SCAN_DIRS = [
  "skills",
  ".claude/skills",
  ".agents/skills",
] as const;

const EXISTS_CONFLICT = "exists-conflict" as const;

const EXCLUDED_ENTRY_NAMES = new Set([
  ".git",
  MANAGED_COPY_MARKER,
  "node_modules",
  ".DS_Store",
  ".envrc",
  ".npmrc",
  ".netrc",
]);

const SAFE_ENV_FILENAMES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
]);

export const SKILL_IMPORT_STATUSES = [
  "candidate",
  "imported",
  "exists-same",
  EXISTS_CONFLICT,
  "repo-conflict",
  "invalid",
  "failed",
] as const;

export type SkillImportStatus = (typeof SKILL_IMPORT_STATUSES)[number];

export const SKILL_CONFLICT_CONTENTS = ["same", "different"] as const;

export type SkillConflictContent = (typeof SKILL_CONFLICT_CONTENTS)[number];

export interface SkillImportItem {
  dirName: string;
  name?: string;
  description?: string;
  repo: string;
  sourcePath: string;
  destinationPath: string;
  status: SkillImportStatus;
  conflictContent?: SkillConflictContent;
  conflictsWith?: string[];
  detail?: string;
}

export interface ImportSkillsOptions {
  apply?: boolean;
  repos?: readonly string[];
  skills?: readonly string[];
}

export interface ImportSkillsReport {
  applied: boolean;
  destination: string;
  hasErrors: boolean;
  scannedRepos: string[];
  skippedUnclonedRepos: string[];
  unmatchedSkills: string[];
  items: SkillImportItem[];
}

interface TreeInspectionResult {
  safe: boolean;
  digest?: string;
  error?: string;
}

interface ScannedRepoSkill {
  repo: string;
  dirName: string;
  sourcePath: string;
  realDirPath: string;
  scanOrder: number;
  fromSymlink: boolean;
  name?: string;
  description?: string;
  digest?: string;
  errors: string[];
}

interface ExistingHomeSkill {
  dirName: string;
  name?: string;
  digest?: string;
  isSkillDir: boolean;
}

interface CandidateCopyEntry {
  item: SkillImportItem;
  skill: ScannedRepoSkill;
}

const isExcludedEntryName = (name: string) => {
  if (EXCLUDED_ENTRY_NAMES.has(name) || name === ".env") {
    return true;
  }

  return name.startsWith(".env.") && !SAFE_ENV_FILENAMES.has(name);
};

const isSafeSkillDirName = (name: string) => {
  if (!name || name.startsWith(".")) {
    return false;
  }

  if (name.includes("/") || name.includes("\\")) {
    return false;
  }

  return isSafeRelativePath(name);
};

const formatSourceRef = (
  skill: Pick<ScannedRepoSkill, "repo" | "sourcePath">
) => `${skill.repo}:${skill.sourcePath}`;

/**
 * Compute deduplicated relative directories to scan inside each child repository,
 * ordered from canonical source directories to harness target directories.
 */
export const getSkillScanDirs = (config: HomeRepoConfig) => {
  const seen = new Set<string>();
  const dirs: string[] = [];

  for (const candidate of [
    DEFAULT_SKILLS_SOURCE_DIR,
    ...DEFAULT_SKILL_SCAN_DIRS,
    ...config.skills.targets,
  ]) {
    if (isSafeRelativePath(candidate)) {
      const normalized = normalizeRelativePosixPath(candidate);

      if (!seen.has(normalized)) {
        seen.add(normalized);
        dirs.push(normalized);
      }
    }
  }

  return dirs;
};

interface SymlinkCheckResult {
  token?: string;
  error?: string;
}

const inspectSymlinkEntry = async (
  entryAbsPath: string,
  relPosix: string,
  skillRealDir: string
) => {
  const linkTarget = await readlink(entryAbsPath);

  if (path.isAbsolute(linkTarget)) {
    return {
      error: `Absolute symlink in skill directory: ${relPosix}`,
    } satisfies SymlinkCheckResult;
  }

  try {
    const resolvedReal = await realpath(entryAbsPath);

    if (!isInsideOrSameDir(resolvedReal, skillRealDir)) {
      return {
        error: `Symlink escapes skill directory: ${relPosix}`,
      } satisfies SymlinkCheckResult;
    }

    const parentReal = await realpath(path.dirname(entryAbsPath));

    if (isInsideOrSameDir(parentReal, resolvedReal)) {
      return {
        error: `Symlink creates a directory cycle in skill directory: ${relPosix}`,
      } satisfies SymlinkCheckResult;
    }

    const targetRel = toPosixPath(path.relative(skillRealDir, resolvedReal));

    if (
      targetRel !== "" &&
      targetRel.split("/").some((segment) => isExcludedEntryName(segment))
    ) {
      return {
        error: `Symlink points to excluded path in skill directory: ${relPosix}`,
      } satisfies SymlinkCheckResult;
    }
  } catch {
    return {
      error: `Broken symlink in skill directory: ${relPosix}`,
    } satisfies SymlinkCheckResult;
  }

  return {
    token: `${relPosix}\0S\0${toPosixPath(linkTarget)}\0`,
  } satisfies SymlinkCheckResult;
};

const compareCodeUnits = (a: string, b: string) => {
  if (a < b) {
    return -1;
  }

  if (a > b) {
    return 1;
  }

  return 0;
};

const inspectSkillTree = async (skillRealDir: string) => {
  const tokens: string[] = [];
  const errors: string[] = [];

  const visitDir = async (currentDir: string, relBase: string) => {
    let rawEntries: Dirent[];

    try {
      rawEntries = await readdir(currentDir, { withFileTypes: true });
    } catch (error) {
      errors.push(
        `Failed to read directory ${relBase || "."}: ${error instanceof Error ? error.message : String(error)}`
      );

      return;
    }

    const entries = rawEntries.toSorted((a, b) => a.name.localeCompare(b.name));

    await Promise.all(
      entries.map(async (entry) => {
        if (isExcludedEntryName(entry.name)) {
          return;
        }

        const entryAbsPath = path.join(currentDir, entry.name);

        const relPosix =
          relBase === "" ? entry.name : path.posix.join(relBase, entry.name);

        try {
          const entryStat = await lstat(entryAbsPath);

          if (entryStat.isSymbolicLink()) {
            const check = await inspectSymlinkEntry(
              entryAbsPath,
              relPosix,
              skillRealDir
            );

            if (check.error !== undefined) {
              errors.push(check.error);

              return;
            }

            if (check.token !== undefined) {
              tokens.push(check.token);
            }

            return;
          }

          if (entryStat.isDirectory()) {
            tokens.push(`${relPosix}\0D\0`);
            await visitDir(entryAbsPath, relPosix);

            return;
          }

          if (entryStat.isFile()) {
            const content = await readFile(entryAbsPath);

            const fileDigest = createHash("sha256")
              .update(content)
              .digest("hex");

            tokens.push(`${relPosix}\0F\0${fileDigest}\0`);

            return;
          }

          errors.push(`Unsupported file type in skill directory: ${relPosix}`);
        } catch (error) {
          errors.push(
            `Failed to read ${relPosix}: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      })
    );
  };

  await visitDir(skillRealDir, "");

  if (errors.length > 0) {
    const [firstError] = errors.toSorted(compareCodeUnits);

    return {
      error: firstError,
      safe: false,
    } satisfies TreeInspectionResult;
  }

  const hash = createHash("sha256");

  for (const token of tokens.toSorted((a, b) => a.localeCompare(b))) {
    hash.update(token);
  }

  return {
    digest: hash.digest("hex"),
    safe: true,
  } satisfies TreeInspectionResult;
};

const inspectValidSkillContent = async (skillRealDir: string) => {
  const tree = await inspectSkillTree(skillRealDir);

  if (!tree.safe) {
    return {
      errors: [tree.error ?? "Unsafe skill directory"],
    };
  }

  const skillMdPath = path.join(skillRealDir, SKILL_FILENAME);

  try {
    const skillMdStat = await stat(skillMdPath);

    if (!skillMdStat.isFile()) {
      return {
        errors: [`${SKILL_FILENAME} is not a regular file`],
      };
    }

    const content = await readFile(skillMdPath, "utf-8");
    const validated = validateFrontmatter(content);

    return {
      description: validated.description,
      digest: tree.digest,
      errors: validated.errors,
      name: validated.name,
    };
  } catch (error) {
    return {
      errors: [
        `Failed to read ${SKILL_FILENAME}: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
};

const hasSkillFile = async (dirPath: string) => {
  try {
    const fileStat = await lstat(path.join(dirPath, SKILL_FILENAME));

    return fileStat.isFile() || fileStat.isSymbolicLink();
  } catch {
    return false;
  }
};

const pathExistsLstat = async (targetPath: string) => {
  try {
    await lstat(targetPath);

    return true;
  } catch {
    return false;
  }
};

const inspectSymlinkScanEntry = async (
  repoName: string,
  repoRealRoot: string,
  sourcePath: string,
  entryName: string,
  entryPath: string,
  scanOrder: number
) => {
  let resolvedEntry: string;

  try {
    resolvedEntry = await realpath(entryPath);
  } catch {
    const linkTarget = await readlink(entryPath);
    const lexicalTarget = path.resolve(path.dirname(entryPath), linkTarget);

    if (!isInsideOrSameDir(lexicalTarget, repoRealRoot)) {
      return {
        scanOrder,
        sourcePath,
        dirName: entryName,
        errors: ["Symlink escapes repository root"],
        fromSymlink: true,
        realDirPath: entryPath,
        repo: repoName,
      } satisfies ScannedRepoSkill;
    }

    return null;
  }

  if (!isInsideOrSameDir(resolvedEntry, repoRealRoot)) {
    return {
      scanOrder,
      sourcePath,
      dirName: entryName,
      errors: ["Symlink escapes repository root"],
      fromSymlink: true,
      realDirPath: entryPath,
      repo: repoName,
    } satisfies ScannedRepoSkill;
  }

  const targetStat = await stat(resolvedEntry);

  if (
    !targetStat.isDirectory() ||
    (await pathExistsLstat(path.join(resolvedEntry, MANAGED_COPY_MARKER))) ||
    !(await hasSkillFile(resolvedEntry))
  ) {
    return null;
  }

  const inspected = await inspectValidSkillContent(resolvedEntry);

  return {
    scanOrder,
    sourcePath,
    description: inspected.description,
    digest: inspected.digest,
    dirName: entryName,
    errors: inspected.errors,
    fromSymlink: true,
    name: inspected.name,
    realDirPath: resolvedEntry,
    repo: repoName,
  } satisfies ScannedRepoSkill;
};

const inspectScanEntry = async (
  repoName: string,
  repoRealRoot: string,
  scanDir: string,
  scanRealPath: string,
  scanOrder: number,
  scanDirIsSymlink: boolean,
  entry: Dirent
) => {
  if (!isSafeSkillDirName(entry.name)) {
    return null;
  }

  const entryPath = path.join(scanRealPath, entry.name);
  const sourcePath = path.posix.join(scanDir, entry.name);

  try {
    const entryStat = await lstat(entryPath);

    if (entryStat.isSymbolicLink()) {
      return await inspectSymlinkScanEntry(
        repoName,
        repoRealRoot,
        sourcePath,
        entry.name,
        entryPath,
        scanOrder
      );
    }

    if (!entryStat.isDirectory()) {
      return null;
    }

    if (
      (await pathExistsLstat(path.join(entryPath, MANAGED_COPY_MARKER))) ||
      !(await hasSkillFile(entryPath))
    ) {
      return null;
    }

    const inspected = await inspectValidSkillContent(entryPath);

    return {
      scanOrder,
      sourcePath,
      description: inspected.description,
      digest: inspected.digest,
      dirName: entry.name,
      errors: inspected.errors,
      fromSymlink: scanDirIsSymlink,
      name: inspected.name,
      realDirPath: entryPath,
      repo: repoName,
    } satisfies ScannedRepoSkill;
  } catch (error) {
    return {
      scanOrder,
      sourcePath,
      dirName: entry.name,
      errors: [
        `Failed to inspect skill directory: ${error instanceof Error ? error.message : String(error)}`,
      ],
      fromSymlink: scanDirIsSymlink,
      realDirPath: entryPath,
      repo: repoName,
    } satisfies ScannedRepoSkill;
  }
};

const scanSingleDirectoryInRepo = async (
  repoName: string,
  repoRealRoot: string,
  scanDir: string,
  scanOrder: number
) => {
  const scanAbsPath = resolveSafePath(repoRealRoot, scanDir);

  let scanDirIsSymlink = false;
  let scanRealPath: string;
  let rawEntries: Dirent[];

  try {
    const linkStat = await lstat(scanAbsPath);
    scanDirIsSymlink = linkStat.isSymbolicLink();
    scanRealPath = await realpath(scanAbsPath);

    if (!isInsideOrSameDir(scanRealPath, repoRealRoot)) {
      const empty: ScannedRepoSkill[] = [];

      return empty;
    }

    const dirStat = await stat(scanRealPath);

    if (!dirStat.isDirectory()) {
      const empty: ScannedRepoSkill[] = [];

      return empty;
    }

    rawEntries = await readdir(scanRealPath, { withFileTypes: true });
  } catch {
    const empty: ScannedRepoSkill[] = [];

    return empty;
  }

  const entries = rawEntries.toSorted((a, b) => a.name.localeCompare(b.name));

  const inspected = await Promise.all(
    entries.map(
      async (entry) =>
        await inspectScanEntry(
          repoName,
          repoRealRoot,
          scanDir,
          scanRealPath,
          scanOrder,
          scanDirIsSymlink,
          entry
        )
    )
  );

  const found: ScannedRepoSkill[] = [];

  for (const item of inspected) {
    if (item !== null) {
      found.push(item);
    }
  }

  return found;
};

const shouldReplacePreferredSkill = (
  existing: ScannedRepoSkill,
  candidate: ScannedRepoSkill
) => {
  if (existing.fromSymlink !== candidate.fromSymlink) {
    return !candidate.fromSymlink;
  }

  return candidate.scanOrder < existing.scanOrder;
};

const deduplicateRepoSkills = (skills: readonly ScannedRepoSkill[]) => {
  const byRealPath = new Map<string, ScannedRepoSkill>();

  for (const skill of skills) {
    const existing = byRealPath.get(skill.realDirPath);

    if (
      existing === undefined ||
      shouldReplacePreferredSkill(existing, skill)
    ) {
      byRealPath.set(skill.realDirPath, skill);
    }
  }

  const byIdenticalCopy = new Map<string, ScannedRepoSkill>();
  const deduped: ScannedRepoSkill[] = [];

  for (const skill of byRealPath.values()) {
    if (skill.errors.length > 0 || skill.digest === undefined) {
      deduped.push(skill);
    } else {
      const key = `${skill.dirName.toLowerCase()}\0${skill.digest}`;
      const existing = byIdenticalCopy.get(key);

      if (
        existing === undefined ||
        shouldReplacePreferredSkill(existing, skill)
      ) {
        byIdenticalCopy.set(key, skill);
      }
    }
  }

  return [...deduped, ...byIdenticalCopy.values()];
};

const scanRepoForSkills = async (
  rootDir: string,
  config: HomeRepoConfig,
  repo: RepoEntry,
  scanDirs: readonly string[]
) => {
  const relPath = getRepoRelativePath(config, repo);
  const repoRoot = resolveSafePath(rootDir, relPath);

  let repoRealRoot: string;

  try {
    const repoStat = await stat(repoRoot);

    if (!repoStat.isDirectory()) {
      const empty: ScannedRepoSkill[] = [];

      return { cloned: false, repo: repo.name, skills: empty };
    }

    repoRealRoot = await realpath(repoRoot);
  } catch {
    const empty: ScannedRepoSkill[] = [];

    return { cloned: false, repo: repo.name, skills: empty };
  }

  const perDir = await Promise.all(
    scanDirs.map(
      async (scanDir, scanOrder) =>
        await scanSingleDirectoryInRepo(
          repo.name,
          repoRealRoot,
          scanDir,
          scanOrder
        )
    )
  );

  return {
    cloned: true,
    repo: repo.name,
    skills: deduplicateRepoSkills(perDir.flat()),
  };
};

const readExistingFrontmatterName = async (realDir: string) => {
  try {
    const skillMdPath = path.join(realDir, SKILL_FILENAME);
    const skillMdStat = await stat(skillMdPath);

    if (!skillMdStat.isFile()) {
      return null;
    }

    const content = await readFile(skillMdPath, "utf-8");
    const { name } = parseFrontmatter(content);

    return name ?? null;
  } catch {
    return null;
  }
};

const inspectSingleExistingHomeSkill = async (
  sourceDir: string,
  entry: Dirent
) => {
  if (entry.name.startsWith(".")) {
    return null;
  }

  const entryPath = path.join(sourceDir, entry.name);

  try {
    const entryStat = await lstat(entryPath);

    if (!entryStat.isDirectory()) {
      return {
        dirName: entry.name,
        isSkillDir: false,
      } satisfies ExistingHomeSkill;
    }

    const realDir = await realpath(entryPath);

    if (!(await hasSkillFile(realDir))) {
      return {
        dirName: entry.name,
        isSkillDir: false,
      } satisfies ExistingHomeSkill;
    }

    const [tree, parsedName] = await Promise.all([
      inspectSkillTree(realDir),
      readExistingFrontmatterName(realDir),
    ]);

    return {
      digest: tree.digest,
      dirName: entry.name,
      isSkillDir: true,
      name: parsedName ?? undefined,
    } satisfies ExistingHomeSkill;
  } catch {
    return {
      dirName: entry.name,
      isSkillDir: false,
    } satisfies ExistingHomeSkill;
  }
};

const inspectExistingHomeSkills = async (rootDir: string) => {
  const sourceDir = resolveSafePath(rootDir, DEFAULT_SKILLS_SOURCE_DIR);

  let entries: Dirent[];

  try {
    entries = await readdir(sourceDir, { withFileTypes: true });
  } catch {
    return {
      byDirName: new Map<string, ExistingHomeSkill>(),
      byFrontmatterName: new Map<string, ExistingHomeSkill>(),
      byLowerDirName: new Map<string, ExistingHomeSkill>(),
    };
  }

  const inspected = await Promise.all(
    entries.map(
      async (entry) => await inspectSingleExistingHomeSkill(sourceDir, entry)
    )
  );

  const byDirName = new Map<string, ExistingHomeSkill>();
  const byLowerDirName = new Map<string, ExistingHomeSkill>();
  const byFrontmatterName = new Map<string, ExistingHomeSkill>();

  for (const existing of inspected) {
    if (existing !== null) {
      byDirName.set(existing.dirName, existing);
      byLowerDirName.set(existing.dirName.toLowerCase(), existing);

      if (existing.name !== undefined && existing.name !== "") {
        byFrontmatterName.set(existing.name, existing);
      }
    }
  }

  return { byDirName, byFrontmatterName, byLowerDirName };
};

const buildConflictDetail = (
  skill: ScannedRepoSkill,
  peers: readonly ScannedRepoSkill[],
  conflictContent: SkillConflictContent
) => {
  const peerRefs = peers
    .map((peer) => formatSourceRef(peer))
    .toSorted((a, b) => a.localeCompare(b));

  const otherRepos = new Set(peers.map((peer) => peer.repo));
  otherRepos.add(skill.repo);

  const hint =
    otherRepos.size > 1
      ? "use --repo <name> to select"
      : `reconcile duplicate paths inside repository "${skill.repo}"`;

  const lowerDir = skill.dirName.toLowerCase();

  const hasDirCollision = peers.some(
    (peer) => peer.dirName.toLowerCase() === lowerDir
  );

  if (!hasDirCollision && skill.name !== undefined) {
    return `frontmatter name "${skill.name}" conflicts with ${peerRefs.join(", ")} (${hint})`;
  }

  const label = conflictContent === "same" ? "identical" : "differs";

  return `${label} across ${peerRefs.join(", ")} (${hint})`;
};

const getExistingDirDetail = (
  existingDir: ExistingHomeSkill,
  isSame: boolean,
  destination: string
) => {
  if (isSame) {
    return `already exists in ${destination}/ with identical content`;
  }

  if (existingDir.isSkillDir) {
    return `already exists in ${destination}/ with different content`;
  }

  return `destination path already exists in ${destination}/`;
};

const classifyAgainstHome = (
  skill: ScannedRepoSkill,
  existing: {
    byDirName: ReadonlyMap<string, ExistingHomeSkill>;
    byLowerDirName: ReadonlyMap<string, ExistingHomeSkill>;
    byFrontmatterName: ReadonlyMap<string, ExistingHomeSkill>;
  },
  destination: string
) => {
  const destinationPath = path.posix.join(destination, skill.dirName);

  if (skill.errors.length > 0) {
    return {
      destinationPath,
      description: skill.description,
      detail: skill.errors.join("; "),
      dirName: skill.dirName,
      name: skill.name,
      repo: skill.repo,
      sourcePath: skill.sourcePath,
      status: "invalid",
    } satisfies SkillImportItem;
  }

  const existingDir = existing.byDirName.get(skill.dirName);

  if (existingDir !== undefined) {
    const isSame =
      existingDir.isSkillDir &&
      existingDir.digest !== undefined &&
      existingDir.digest === skill.digest;

    return {
      destinationPath,
      description: skill.description,
      detail: getExistingDirDetail(existingDir, isSame, destination),
      dirName: skill.dirName,
      name: skill.name,
      repo: skill.repo,
      sourcePath: skill.sourcePath,
      status: isSame ? "exists-same" : EXISTS_CONFLICT,
    } satisfies SkillImportItem;
  }

  const existingCaseDir = existing.byLowerDirName.get(
    skill.dirName.toLowerCase()
  );

  if (existingCaseDir !== undefined) {
    return {
      destinationPath,
      description: skill.description,
      detail: `case-insensitive path conflict with ${destination}/${existingCaseDir.dirName}`,
      dirName: skill.dirName,
      name: skill.name,
      repo: skill.repo,
      sourcePath: skill.sourcePath,
      status: EXISTS_CONFLICT,
    } satisfies SkillImportItem;
  }

  const existingName =
    skill.name === undefined
      ? undefined
      : existing.byFrontmatterName.get(skill.name);

  if (existingName !== undefined) {
    return {
      destinationPath,
      description: skill.description,
      detail: `frontmatter name "${skill.name}" already exists in ${destination}/${existingName.dirName}`,
      dirName: skill.dirName,
      name: skill.name,
      repo: skill.repo,
      sourcePath: skill.sourcePath,
      status: EXISTS_CONFLICT,
    } satisfies SkillImportItem;
  }

  return null;
};

const classifyRemainingValid = (
  remainingValid: readonly ScannedRepoSkill[],
  destination: string
) => {
  const items: SkillImportItem[] = [];
  const candidateEntries: CandidateCopyEntry[] = [];

  for (const skill of remainingValid) {
    const destinationPath = path.posix.join(destination, skill.dirName);
    const lowerDir = skill.dirName.toLowerCase();

    const peers = remainingValid.filter(
      (other) =>
        other !== skill &&
        (other.dirName.toLowerCase() === lowerDir ||
          (skill.name !== undefined && other.name === skill.name))
    );

    if (peers.length > 0) {
      const allSameContent = peers.every(
        (peer) =>
          peer.dirName.toLowerCase() === lowerDir &&
          peer.digest !== undefined &&
          peer.digest === skill.digest
      );

      const conflictContent: SkillConflictContent = allSameContent
        ? "same"
        : "different";

      const conflictsWith = peers
        .map((peer) => formatSourceRef(peer))
        .toSorted((a, b) => a.localeCompare(b));

      items.push({
        conflictContent,
        conflictsWith,
        destinationPath,
        description: skill.description,
        detail: buildConflictDetail(skill, peers, conflictContent),
        dirName: skill.dirName,
        name: skill.name,
        repo: skill.repo,
        sourcePath: skill.sourcePath,
        status: "repo-conflict",
      });
    } else {
      const item: SkillImportItem = {
        destinationPath,
        description: skill.description,
        dirName: skill.dirName,
        name: skill.name,
        repo: skill.repo,
        sourcePath: skill.sourcePath,
        status: "candidate",
      };

      items.push(item);
      candidateEntries.push({ item, skill });
    }
  }

  return { candidateEntries, items };
};

const classifySkills = (
  scannedSkills: readonly ScannedRepoSkill[],
  existing: {
    byDirName: ReadonlyMap<string, ExistingHomeSkill>;
    byLowerDirName: ReadonlyMap<string, ExistingHomeSkill>;
    byFrontmatterName: ReadonlyMap<string, ExistingHomeSkill>;
  },
  destination: string
) => {
  const items: SkillImportItem[] = [];
  const remainingValid: ScannedRepoSkill[] = [];

  for (const skill of scannedSkills) {
    const classified = classifyAgainstHome(skill, existing, destination);

    if (classified === null) {
      remainingValid.push(skill);
    } else {
      items.push(classified);
    }
  }

  const remaining = classifyRemainingValid(remainingValid, destination);

  return {
    candidateEntries: remaining.candidateEntries,
    items: [...items, ...remaining.items],
  };
};

const shouldCopyRelativeEntry = (sourceRoot: string, currentPath: string) => {
  const rel = path.relative(sourceRoot, currentPath);

  if (rel === "") {
    return true;
  }

  const segments = toPosixPath(rel).split("/");

  return !segments.some((segment) => isExcludedEntryName(segment));
};

const assertSafeDestinationDir = async (
  rootDir: string,
  relativeSource: string
) => {
  const rootReal = await realpath(rootDir);
  const homeSourceDir = resolveSafePath(rootDir, relativeSource);
  const segments = toPosixPath(path.posix.normalize(relativeSource)).split("/");

  const ancestorPaths = segments.map((_, index) =>
    path.join(rootDir, ...segments.slice(0, index + 1))
  );

  const checks = await Promise.all(
    ancestorPaths.map(async (ancestorPath) => {
      if (!(await pathExistsLstat(ancestorPath))) {
        return true;
      }

      let ancestorReal: string;

      try {
        ancestorReal = await realpath(ancestorPath);
      } catch (error) {
        if (enoentErrorSchema.safeParse(error).success) {
          throw new Error(
            `Skills source directory "${relativeSource}" contains a broken symlink.`,
            { cause: error }
          );
        }

        throw error;
      }

      return isInsideOrSameDir(ancestorReal, rootReal);
    })
  );

  if (checks.some((inside) => !inside)) {
    throw new Error(
      `Skills source directory "${relativeSource}" resolves outside Home Repo root.`
    );
  }

  await mkdir(homeSourceDir, { recursive: true });
  const homeSourceReal = await realpath(homeSourceDir);

  if (!isInsideOrSameDir(homeSourceReal, rootReal)) {
    throw new Error(
      `Skills source directory "${relativeSource}" resolves outside Home Repo root.`
    );
  }

  return homeSourceReal;
};

const copyCandidateSkill = async (
  homeSourceDir: string,
  destination: string,
  entry: CandidateCopyEntry
) => {
  const destPath = resolveSafePath(homeSourceDir, entry.skill.dirName);

  if (await pathExistsLstat(destPath)) {
    entry.item.status = EXISTS_CONFLICT;
    entry.item.detail = `destination path already exists in ${destination}/`;

    return false;
  }

  const stagingRoot = path.join(
    homeSourceDir,
    `.home-repo-import-${randomBytes(6).toString("hex")}`
  );

  const stagingPath = path.join(stagingRoot, entry.skill.dirName);

  try {
    await mkdir(stagingRoot, { recursive: true });

    await cp(entry.skill.realDirPath, stagingPath, {
      errorOnExist: true,
      filter: (src) => shouldCopyRelativeEntry(entry.skill.realDirPath, src),
      force: false,
      recursive: true,
      verbatimSymlinks: true,
    });

    const verified = await inspectSkillTree(stagingPath);

    if (!verified.safe || verified.digest !== entry.skill.digest) {
      entry.item.status = "failed";

      entry.item.detail = verified.safe
        ? "source skill changed during copy"
        : (verified.error ?? "copied skill failed safety verification");

      return true;
    }

    if (await pathExistsLstat(destPath)) {
      entry.item.status = EXISTS_CONFLICT;
      entry.item.detail = `destination path already exists in ${destination}/`;

      return false;
    }

    await rename(stagingPath, destPath);
    entry.item.status = "imported";

    return false;
  } catch (error) {
    entry.item.status = "failed";
    entry.item.detail = error instanceof Error ? error.message : String(error);

    return true;
  } finally {
    await rm(stagingRoot, { force: true, recursive: true });
  }
};

const sortImportItems = (items: readonly SkillImportItem[]) =>
  items.toSorted(
    (a, b) =>
      a.dirName.localeCompare(b.dirName) ||
      a.repo.localeCompare(b.repo) ||
      a.sourcePath.localeCompare(b.sourcePath)
  );

const findUnmatchedSkillFilters = (
  requestedSkills: readonly string[],
  matchedSkills: readonly ScannedRepoSkill[]
) => {
  if (requestedSkills.length === 0) {
    const empty: string[] = [];

    return empty;
  }

  const matchedKeys = new Set<string>();

  for (const skill of matchedSkills) {
    matchedKeys.add(skill.dirName);

    if (skill.name !== undefined && skill.name !== "") {
      matchedKeys.add(skill.name);
    }
  }

  return [...new Set(requestedSkills)].filter((req) => !matchedKeys.has(req));
};

/**
 * Scan cloned child repositories for Agent Skills and optionally copy non-conflicting candidates
 * into the Home Repo skills source directory.
 */
export const importSkillsFromRepos = async (
  rootDir: string,
  config: HomeRepoConfig,
  options: ImportSkillsOptions = {}
) => {
  const requestedRepos = options.repos ?? [];
  const requestedSkills = options.skills ?? [];
  assertKnownRepos(config, requestedRepos);

  const repoFilter = new Set(requestedRepos);
  const skillFilter = new Set(requestedSkills);

  const targetRepos =
    repoFilter.size > 0
      ? config.repos.filter((repo) => repoFilter.has(repo.name))
      : config.repos;

  const destination = toPosixPath(DEFAULT_SKILLS_SOURCE_DIR);
  const scanDirs = getSkillScanDirs(config);

  const [repoScanResults, existingHome] = await Promise.all([
    mapWithConcurrency(
      targetRepos,
      resolveDefaultConcurrency(),
      async (repo) => await scanRepoForSkills(rootDir, config, repo, scanDirs)
    ),
    inspectExistingHomeSkills(rootDir),
  ]);

  const scannedRepos: string[] = [];
  const skippedUnclonedRepos: string[] = [];
  const allScannedSkills: ScannedRepoSkill[] = [];

  for (const result of repoScanResults) {
    if (result.cloned) {
      scannedRepos.push(result.repo);
      allScannedSkills.push(...result.skills);
    } else {
      skippedUnclonedRepos.push(result.repo);
    }
  }

  const filteredSkills =
    skillFilter.size > 0
      ? allScannedSkills.filter(
          (skill) =>
            skillFilter.has(skill.dirName) ||
            (skill.name !== undefined && skillFilter.has(skill.name))
        )
      : allScannedSkills;

  const unmatchedSkills = findUnmatchedSkillFilters(
    requestedSkills,
    filteredSkills
  );

  const { candidateEntries, items } = classifySkills(
    filteredSkills,
    existingHome,
    destination
  );

  const apply = options.apply === true;
  let hasErrors = false;

  if (apply && candidateEntries.length > 0) {
    const homeSourceDir = await assertSafeDestinationDir(
      rootDir,
      DEFAULT_SKILLS_SOURCE_DIR
    );

    const copyErrors = await mapWithConcurrency(
      candidateEntries,
      resolveDefaultConcurrency(),
      async (entry) =>
        await copyCandidateSkill(homeSourceDir, destination, entry)
    );

    hasErrors = copyErrors.some(Boolean);
  }

  return {
    destination,
    hasErrors,
    scannedRepos,
    skippedUnclonedRepos,
    unmatchedSkills,
    applied: apply,
    items: sortImportItems(items),
  } satisfies ImportSkillsReport;
};
