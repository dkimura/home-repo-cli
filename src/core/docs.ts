import {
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

import {
  resolveSafePath,
  stripTrailingChar,
  toPosixPath,
} from "../utils/paths.ts";
import type { HomeRepoConfig, RepoEntry } from "./config.ts";
import { getRepoRelativePath } from "./config.ts";

export const DOCS_START_MARKER = "<!-- home-repo:other-repos:start -->";
export const DOCS_END_MARKER = "<!-- home-repo:other-repos:end -->";
export const GENERATED_AREA_HEADER = "<!-- home-repo:generated -->";
const DEFAULT_AREA_NAME = "other";

export const formatRepoPointerLine = (
  config: HomeRepoConfig,
  repo: RepoEntry
) => {
  const relPath = getRepoRelativePath(config, repo);

  const descPart =
    repo.description !== undefined && repo.description !== ""
      ? ` (${repo.description})`
      : "";

  const hintPart =
    repo.hint !== undefined && repo.hint !== "" ? ` ${repo.hint}` : "";

  return `- **${repo.name}**${descPart}: \`${relPath}\`. Clone from \`${repo.url}\` if missing.${hintPart}`;
};

export const isProgressiveDisclosureActive = (config: HomeRepoConfig) =>
  config.repos.length > config.settings.progressiveDisclosureThreshold;

const groupReposByArea = (config: HomeRepoConfig) => {
  const groups = new Map<string, RepoEntry[]>();

  for (const repo of config.repos) {
    const area = repo.area ?? DEFAULT_AREA_NAME;
    const list = groups.get(area) ?? [];
    list.push(repo);
    groups.set(area, list);
  }

  const sortedEntries = [...groups.entries()].toSorted(([a], [b]) => {
    if (a === DEFAULT_AREA_NAME) {
      return 1;
    }

    if (b === DEFAULT_AREA_NAME) {
      return -1;
    }

    return a.localeCompare(b);
  });

  return new Map(sortedEntries);
};

export const renderOtherReposSection = (config: HomeRepoConfig) => {
  const lines: string[] = [DOCS_START_MARKER, "## Other Repos", ""];

  if (config.repos.length === 0) {
    lines.push(
      "_No repositories configured yet. Run `home-repo add <url>` to add one._"
    );
  } else if (isProgressiveDisclosureActive(config)) {
    const groups = groupReposByArea(config);

    const areasDirPosix = stripTrailingChar(
      toPosixPath(config.settings.areasDir),
      "/"
    );

    for (const [area, repos] of groups.entries()) {
      const areaMeta = config.areas[area];

      const descPart =
        areaMeta?.description !== undefined && areaMeta.description !== ""
          ? ` (${areaMeta.description})`
          : "";

      const areaLink = `${areasDirPosix}/${area}.md`;

      const countLabel =
        repos.length === 1 ? "1 repo" : `${repos.length} repos`;

      lines.push(
        `- **${area}**${descPart}: see [${areaLink}](${areaLink}) (${countLabel})`
      );
    }
  } else {
    for (const repo of config.repos) {
      lines.push(formatRepoPointerLine(config, repo));
    }
  }

  lines.push(DOCS_END_MARKER);

  return lines.join("\n");
};

export const renderAreaFileContent = (
  config: HomeRepoConfig,
  area: string,
  repos: readonly RepoEntry[]
) => {
  const areaMeta = config.areas[area];
  const lines: string[] = [GENERATED_AREA_HEADER, `# ${area} Repos`, ""];

  if (areaMeta?.description !== undefined && areaMeta.description !== "") {
    lines.push(areaMeta.description, "");
  }

  for (const repo of repos) {
    lines.push(formatRepoPointerLine(config, repo));
  }

  return `${lines.join("\n")}\n`;
};

const countMarkerOccurrences = (text: string, marker: string) =>
  text.split(marker).length - 1;

export const updateMarkedSection = (
  existing: string | null,
  section: string,
  fallbackTitle: string
) => {
  if (existing === null || existing.trim() === "") {
    return `# ${fallbackTitle}\n\n${section}\n`;
  }

  const startCount = countMarkerOccurrences(existing, DOCS_START_MARKER);
  const endCount = countMarkerOccurrences(existing, DOCS_END_MARKER);

  if (startCount === 0 && endCount === 0) {
    const trimmedEnd = stripTrailingChar(existing, "\n");

    return `${trimmedEnd}\n\n${section}\n`;
  }

  const startIdx = existing.indexOf(DOCS_START_MARKER);
  const endIdx = existing.indexOf(DOCS_END_MARKER);

  if (startCount !== 1 || endCount !== 1 || endIdx <= startIdx) {
    throw new Error(
      `Malformed agent doc markers: expected exactly one "${DOCS_START_MARKER}" before "${DOCS_END_MARKER}".`
    );
  }

  const before = existing.slice(0, startIdx);
  const after = existing.slice(endIdx + DOCS_END_MARKER.length);
  const merged = `${before}${section}${after}`;

  return merged.endsWith("\n") ? merged : `${merged}\n`;
};

export const renderClaudePointerContent = (
  existing: string | null,
  primaryFile: string
) => {
  const pointerLine = `@${toPosixPath(primaryFile)}`;

  if (existing === null || existing.trim() === "") {
    return `${pointerLine}\n`;
  }

  const hasPointer = existing
    .split("\n")
    .some((line) => line.trim() === pointerLine);

  if (hasPointer) {
    return existing;
  }

  return `${pointerLine}\n\n${existing}`;
};

export type DocFileAction = "create" | "update" | "delete" | "unchanged";

export interface PlannedDocChange {
  filePath: string;
  relativePath: string;
  action: DocFileAction;
  content?: string;
  symlinkTarget?: string;
  replaceSymlink?: boolean;
}

const getWriteAction = (existing: string | null, next: string) => {
  if (existing === null) {
    return "create" satisfies DocFileAction;
  }

  if (existing === next) {
    return "unchanged" satisfies DocFileAction;
  }

  return "update" satisfies DocFileAction;
};

const readFileOrNull = async (filePath: string) => {
  try {
    return await readFile(filePath, "utf-8");
  } catch {
    return null;
  }
};

const isAutoGeneratedClaudeFile = (content: string, primaryRel: string) => {
  const trimmed = content.trim();

  const pointerLine = `@${toPosixPath(primaryRel)}`;

  if (trimmed === "" || trimmed === pointerLine) {
    return true;
  }

  const startIdx = content.indexOf(DOCS_START_MARKER);
  const endIdx = content.indexOf(DOCS_END_MARKER);

  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    return false;
  }

  const before = content.slice(0, startIdx).trim();
  const after = content.slice(endIdx + DOCS_END_MARKER.length).trim();

  return (
    (before === "" || before === "# Home Repo" || before === pointerLine) &&
    after === ""
  );
};

const planClaudeSymlinkChange = async (
  claudePath: string,
  claudeRel: string,
  primaryRel: string,
  primaryPath: string
) => {
  const relativeTarget = toPosixPath(
    path.relative(path.dirname(claudePath), primaryPath)
  );

  try {
    const linkStat = await lstat(claudePath);

    if (linkStat.isSymbolicLink()) {
      const currentTarget = toPosixPath(await readlink(claudePath));

      if (currentTarget === relativeTarget) {
        return {
          action: "unchanged",
          filePath: claudePath,
          relativePath: claudeRel,
          symlinkTarget: relativeTarget,
        } satisfies PlannedDocChange;
      }

      return {
        action: "update",
        filePath: claudePath,
        relativePath: claudeRel,
        symlinkTarget: relativeTarget,
      } satisfies PlannedDocChange;
    }

    const existingContent = await readFile(claudePath, "utf-8");

    if (!isAutoGeneratedClaudeFile(existingContent, primaryRel)) {
      throw new Error(
        `Refusing to replace custom ${claudeRel} with a symlink. Move custom instructions into ${primaryRel} or delete ${claudeRel} first.`
      );
    }

    return {
      action: "update",
      filePath: claudePath,
      relativePath: claudeRel,
      symlinkTarget: relativeTarget,
    } satisfies PlannedDocChange;
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.startsWith("Refusing to replace")
    ) {
      throw error;
    }

    return {
      action: "create",
      filePath: claudePath,
      relativePath: claudeRel,
      symlinkTarget: relativeTarget,
    } satisfies PlannedDocChange;
  }
};

const planClaudeFileChange = async (
  rootDir: string,
  config: HomeRepoConfig,
  primaryRel: string,
  primaryPath: string,
  otherReposSection: string
) => {
  const claudeRel = "CLAUDE.md";
  const claudePath = resolveSafePath(rootDir, claudeRel);

  if (config.agentFiles.claude.mode === "symlink") {
    return await planClaudeSymlinkChange(
      claudePath,
      claudeRel,
      primaryRel,
      primaryPath
    );
  }

  let isCurrentlySymlink = false;

  try {
    const stat = await lstat(claudePath);
    isCurrentlySymlink = stat.isSymbolicLink();
  } catch {
    isCurrentlySymlink = false;
  }

  const existingClaude = isCurrentlySymlink
    ? null
    : await readFileOrNull(claudePath);

  const nextClaude =
    config.agentFiles.claude.mode === "mirror"
      ? updateMarkedSection(existingClaude, otherReposSection, "Home Repo")
      : renderClaudePointerContent(existingClaude, primaryRel);

  return {
    action: isCurrentlySymlink
      ? "update"
      : getWriteAction(existingClaude, nextClaude),
    content: nextClaude,
    filePath: claudePath,
    relativePath: claudeRel,
    replaceSymlink: isCurrentlySymlink,
  } satisfies PlannedDocChange;
};

export const planDocsChanges = async (
  rootDir: string,
  config: HomeRepoConfig
) => {
  const changes: PlannedDocChange[] = [];
  const otherReposSection = renderOtherReposSection(config);

  const primaryRel = toPosixPath(config.agentFiles.primary);
  const primaryPath = resolveSafePath(rootDir, primaryRel);
  const existingPrimary = await readFileOrNull(primaryPath);

  const nextPrimary = updateMarkedSection(
    existingPrimary,
    otherReposSection,
    "Home Repo"
  );

  changes.push({
    action: getWriteAction(existingPrimary, nextPrimary),
    content: nextPrimary,
    filePath: primaryPath,
    relativePath: primaryRel,
  });

  const claudeRel = "CLAUDE.md";

  if (config.agentFiles.claude.enabled && primaryRel !== claudeRel) {
    changes.push(
      await planClaudeFileChange(
        rootDir,
        config,
        primaryRel,
        primaryPath,
        otherReposSection
      )
    );
  }

  const areasDirRel = stripTrailingChar(
    toPosixPath(config.settings.areasDir),
    "/"
  );

  const areasDirPath = resolveSafePath(rootDir, areasDirRel);
  const expectedAreaFiles = new Set<string>();

  if (isProgressiveDisclosureActive(config)) {
    const groups = [...groupReposByArea(config).entries()];

    const areaChanges = await Promise.all(
      groups.map(async ([area, repos]) => {
        const rel = `${areasDirRel}/${area}.md`;
        const abs = resolveSafePath(rootDir, rel);
        expectedAreaFiles.add(abs);
        const existingArea = await readFileOrNull(abs);
        const nextArea = renderAreaFileContent(config, area, repos);

        return {
          action: getWriteAction(existingArea, nextArea),
          content: nextArea,
          filePath: abs,
          relativePath: rel,
        } satisfies PlannedDocChange;
      })
    );

    changes.push(...areaChanges);
  }

  try {
    const entries = await readdir(areasDirPath, { withFileTypes: true });
    const candidates: { abs: string; rel: string }[] = [];

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) {
        continue;
      }

      const abs = path.join(areasDirPath, entry.name);

      if (!expectedAreaFiles.has(abs)) {
        candidates.push({ abs, rel: `${areasDirRel}/${entry.name}` });
      }
    }

    const staleChecks = await Promise.all(
      candidates.map(async (item) => ({
        ...item,
        content: await readFileOrNull(item.abs),
      }))
    );

    for (const item of staleChecks) {
      if (item.content?.startsWith(GENERATED_AREA_HEADER) === true) {
        changes.push({
          action: "delete",
          filePath: item.abs,
          relativePath: item.rel,
        });
      }
    }
  } catch {
    return changes;
  }

  return changes;
};

export const applyDocsChanges = async (
  changes: readonly PlannedDocChange[],
  dryRun = false
) => {
  if (dryRun) {
    return;
  }

  const active = changes.filter((change) => change.action !== "unchanged");

  await Promise.all(
    active.map(async (change) => {
      if (change.action === "delete") {
        await rm(change.filePath, { force: true });

        return;
      }

      await mkdir(path.dirname(change.filePath), { recursive: true });

      if (change.symlinkTarget !== undefined) {
        await rm(change.filePath, { force: true });
        await symlink(change.symlinkTarget, change.filePath);

        return;
      }

      if (change.replaceSymlink === true) {
        await rm(change.filePath, { force: true });
      }

      await writeFile(change.filePath, change.content ?? "", "utf-8");
    })
  );
};
