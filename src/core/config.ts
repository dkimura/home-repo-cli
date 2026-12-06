import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import YAML from "yaml";
import { z } from "zod/v4";

import {
  CONFIG_FILENAME,
  isSafeRelativePath,
  normalizeRelativePosixPath,
  toPosixPath,
} from "../utils/paths.ts";

export const DEFAULT_REPOS_DIR = "repos";
export const DEFAULT_AREAS_DIR = "docs/areas";
export const DEFAULT_PRIMARY_AGENT_DOC = "AGENTS.md";
export const DEFAULT_SKILLS_SOURCE_DIR = "skills";
export const DEFAULT_CLAUDE_SKILLS_DIR = ".claude/skills";
export const DEFAULT_AGENTS_SKILLS_DIR = ".agents/skills";
export const PROGRESSIVE_DISCLOSURE_THRESHOLD = 20;
export const DEFAULT_CONCURRENCY = 4;

export const MAX_CONCURRENCY = 32;

/**
 * Resolve default concurrency from HOME_REPO_CONCURRENCY or DEFAULT_CONCURRENCY.
 */
export const resolveDefaultConcurrency = () => {
  const envVal = process.env.HOME_REPO_CONCURRENCY;

  if (envVal !== undefined && envVal !== "") {
    const parsed = Math.trunc(Number(envVal));

    if (Number.isFinite(parsed) && parsed >= 1) {
      return Math.min(parsed, MAX_CONCURRENCY);
    }
  }

  return DEFAULT_CONCURRENCY;
};

const safeRelativePathSchema = z
  .string()
  .min(1)
  .refine((val) => isSafeRelativePath(val), {
    message:
      "Must be a safe relative path (no absolute paths or '..' segments)",
  });

const arePathsEqualOrOverlapping = (pathA: string, pathB: string) => {
  const lowerA = pathA.toLowerCase();
  const lowerB = pathB.toLowerCase();

  return (
    lowerA === lowerB ||
    lowerA.startsWith(`${lowerB}/`) ||
    lowerB.startsWith(`${lowerA}/`)
  );
};

export const areaKeySchema = z
  .string()
  .min(1)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u, {
    message:
      "Area name must contain only alphanumeric characters, '.', '_', or '-'",
  });

export const claudeModeSchema = z.literal([
  false,
  "pointer",
  "mirror",
  "symlink",
]);

export type ClaudeMode = z.infer<typeof claudeModeSchema>;

export const skillsConfigSchema = z.strictObject({
  mode: z.enum(["symlink", "copy"]).default("symlink"),
  targets: z
    .array(safeRelativePathSchema)
    .default([DEFAULT_CLAUDE_SKILLS_DIR, DEFAULT_AGENTS_SKILLS_DIR]),
});

export const repoObjectEntrySchema = z.strictObject({
  area: areaKeySchema.optional(),
  branch: z
    .string()
    .min(1)
    .refine((val) => !val.startsWith("-"), {
      message: "Branch name must not start with '-'",
    })
    .optional(),
  description: z.string().optional(),
  path: safeRelativePathSchema.optional(),
  url: z.string().min(1),
});

export const repoValueSchema = z.union([
  z.string().min(1),
  repoObjectEntrySchema,
]);

export type RepoYamlValue = z.infer<typeof repoValueSchema>;

export interface RepoEntry {
  name: string;
  url: string;
  description?: string;
  area?: string;
  branch?: string;
  path?: string;
}

export interface HomeRepoConfig {
  reposDir: string;
  claude: ClaudeMode;
  skills: z.infer<typeof skillsConfigSchema>;
  repos: RepoEntry[];
}

const toRepoEntry = (name: string, value: RepoYamlValue) => {
  const stringUrl = z.string().safeParse(value);

  if (stringUrl.success) {
    return { name, url: stringUrl.data } satisfies RepoEntry;
  }

  const obj = repoObjectEntrySchema.parse(value);

  const entry: RepoEntry = {
    name,
    url: obj.url,
  };

  if (obj.description !== undefined) {
    entry.description = obj.description;
  }

  if (obj.area !== undefined) {
    entry.area = obj.area;
  }

  if (obj.branch !== undefined) {
    entry.branch = obj.branch;
  }

  if (obj.path !== undefined) {
    entry.path = obj.path;
  }

  return entry;
};

const normalizeReposRecord = (
  reposRecord: Record<string, RepoYamlValue>,
  orderedNames?: readonly string[] | null
) => {
  let keys: string[];

  if (orderedNames === undefined || orderedNames === null) {
    keys = Object.keys(reposRecord);
  } else {
    const orderedSet = new Set(orderedNames);

    keys = [
      ...orderedNames.filter((name) => Object.hasOwn(reposRecord, name)),
      ...Object.keys(reposRecord).filter((name) => !orderedSet.has(name)),
    ];
  }

  const entries: RepoEntry[] = [];

  for (const name of keys) {
    const value = reposRecord[name];

    if (value !== undefined) {
      entries.push(toRepoEntry(name, value));
    }
  }

  return entries;
};

export const FORBIDDEN_REPO_NAMES = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

const repoNameSchema = z
  .string()
  .min(1)
  .refine((val) => !FORBIDDEN_REPO_NAMES.has(val), {
    message: "Repository name is a reserved JavaScript property name",
  });

const checkRepoAreas = (
  repos: Record<string, RepoYamlValue>,
  issues: z.core.$ZodRawIssue[]
) => {
  const seenAreas = new Map<string, string>();
  let hasImplicitOtherArea = false;

  for (const [name, value] of Object.entries(repos)) {
    const parsedObj = repoObjectEntrySchema.safeParse(value);
    const area = parsedObj.success ? parsedObj.data.area : undefined;

    if (area === undefined) {
      hasImplicitOtherArea = true;
    } else {
      const lowerArea = area.toLowerCase();
      const existingArea = seenAreas.get(lowerArea);

      if (existingArea !== undefined && existingArea !== area) {
        issues.push({
          code: "custom",
          input: area,
          message: `Case-colliding area name "${area}" conflicts with "${existingArea}"`,
          path: ["repos", name, "area"],
        });
      } else {
        seenAreas.set(lowerArea, area);
      }
    }
  }

  const otherArea = seenAreas.get("other");

  if (
    hasImplicitOtherArea &&
    otherArea !== undefined &&
    otherArea !== "other"
  ) {
    issues.push({
      code: "custom",
      input: otherArea,
      message: `Case-colliding area name "${otherArea}" conflicts with implicit default area "other"`,
      path: ["repos"],
    });
  }
};

const findOverlappingPath = (
  lowerRelPath: string,
  seenPaths: ReadonlyMap<string, string>
) => {
  for (const [existingLower, existingPath] of seenPaths.entries()) {
    if (
      lowerRelPath.startsWith(`${existingLower}/`) ||
      existingLower.startsWith(`${lowerRelPath}/`)
    ) {
      return existingPath;
    }
  }

  return null;
};

const checkRepoTargetPaths = (
  repos: Record<string, RepoYamlValue>,
  issues: z.core.$ZodRawIssue[]
) => {
  const seenPaths = new Map<string, string>();

  for (const [name, value] of Object.entries(repos)) {
    const parsedObj = repoObjectEntrySchema.safeParse(value);
    const explicitPath = parsedObj.success ? parsedObj.data.path : undefined;
    const rawRelPath = explicitPath ?? name;

    const issuePath: PropertyKey[] =
      explicitPath === undefined ? ["repos", name] : ["repos", name, "path"];

    if (!isSafeRelativePath(rawRelPath)) {
      issues.push({
        code: "custom",
        input: rawRelPath,
        message: `Invalid repository path derived from "${rawRelPath}"`,
        path: issuePath,
      });

      continue;
    }

    const relPath = normalizeRelativePosixPath(rawRelPath);
    const lowerRelPath = relPath.toLowerCase();
    const existingExact = seenPaths.get(lowerRelPath);

    if (existingExact === undefined) {
      const overlapping = findOverlappingPath(lowerRelPath, seenPaths);

      if (overlapping !== null) {
        issues.push({
          code: "custom",
          input: relPath,
          message: `Overlapping repository target path: "${relPath}" conflicts with "${overlapping}"`,
          path: issuePath,
        });
      }
    } else {
      issues.push({
        code: "custom",
        input: relPath,
        message: `Duplicate repository target path: "${relPath}"`,
        path: issuePath,
      });
    }

    seenPaths.set(lowerRelPath, relPath);
  }
};

const validateSingleSkillTarget = (
  rawTarget: string,
  index: number,
  normalizedReposDir: string,
  normalizedSkillsSource: string,
  seenTargets: string[],
  issues: z.core.$ZodRawIssue[]
) => {
  const normalized = normalizeRelativePosixPath(rawTarget);

  if (arePathsEqualOrOverlapping(normalized, normalizedSkillsSource)) {
    issues.push({
      code: "custom",
      input: rawTarget,
      message: `Skills target "${normalized}" overlaps canonical skills source "${normalizedSkillsSource}"`,
      path: ["skills", "targets", index],
    });

    return;
  }

  if (arePathsEqualOrOverlapping(normalized, normalizedReposDir)) {
    issues.push({
      code: "custom",
      input: rawTarget,
      message: `Skills target "${normalized}" overlaps reposDir "${normalizedReposDir}"`,
      path: ["skills", "targets", index],
    });

    return;
  }

  const colliding = seenTargets.find((existing) =>
    arePathsEqualOrOverlapping(normalized, existing)
  );

  if (colliding !== undefined) {
    issues.push({
      code: "custom",
      input: rawTarget,
      message: `Duplicate or overlapping skills target "${normalized}" conflicts with "${colliding}"`,
      path: ["skills", "targets", index],
    });

    return;
  }

  seenTargets.push(normalized);
};

const checkSkillsTargets = (
  reposDir: string,
  targets: readonly string[],
  issues: z.core.$ZodRawIssue[]
) => {
  const normalizedReposDir = normalizeRelativePosixPath(reposDir);

  const normalizedSkillsSource = normalizeRelativePosixPath(
    DEFAULT_SKILLS_SOURCE_DIR
  );

  const seenTargets: string[] = [];

  for (let i = 0; i < targets.length; i += 1) {
    const rawTarget = targets[i];

    if (rawTarget !== undefined) {
      validateSingleSkillTarget(
        rawTarget,
        i,
        normalizedReposDir,
        normalizedSkillsSource,
        seenTargets,
        issues
      );
    }
  }
};

export const homeRepoConfigSchema = z
  .strictObject({
    claude: claudeModeSchema.default("pointer"),
    repos: z.record(repoNameSchema, repoValueSchema).default({}),
    reposDir: safeRelativePathSchema.default(DEFAULT_REPOS_DIR),
    skills: skillsConfigSchema.default({
      mode: "symlink",
      targets: [DEFAULT_CLAUDE_SKILLS_DIR, DEFAULT_AGENTS_SKILLS_DIR],
    }),
  })
  .check((ctx) => {
    checkRepoAreas(ctx.value.repos, ctx.issues);
    checkRepoTargetPaths(ctx.value.repos, ctx.issues);
    checkSkillsTargets(
      ctx.value.reposDir,
      ctx.value.skills.targets,
      ctx.issues
    );
  });

export const generateConfigJsonSchema = () =>
  z.toJSONSchema(homeRepoConfigSchema, {
    io: "input",
    target: "draft-2020-12",
  });

export const formatZodIssues = (
  issues: readonly { path: PropertyKey[]; message: string }[]
) =>
  issues
    .map(
      (issue) =>
        `  - ${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`
    )
    .join("\n");

const toConfigFromParsed = (
  parsed: z.infer<typeof homeRepoConfigSchema>,
  orderedRepoNames?: readonly string[] | null
) =>
  ({
    claude: parsed.claude,
    repos: normalizeReposRecord(parsed.repos, orderedRepoNames),
    reposDir: parsed.reposDir,
    skills: parsed.skills,
  }) satisfies HomeRepoConfig;

export type HomeRepoConfigInput = z.input<typeof homeRepoConfigSchema>;

/**
 * Parse and validate a config input object into the normalized HomeRepoConfig model.
 */
export const parseConfig = (
  raw: HomeRepoConfigInput = {},
  orderedRepoNames?: readonly string[] | null
) => {
  const result = homeRepoConfigSchema.safeParse(raw);

  if (!result.success) {
    throw new Error(
      `Invalid ${CONFIG_FILENAME}:\n${formatZodIssues(result.error.issues)}`
    );
  }

  return toConfigFromParsed(result.data, orderedRepoNames);
};

const toYamlRepoValue = (entry: RepoEntry) => {
  const hasDetails =
    entry.description !== undefined ||
    entry.area !== undefined ||
    entry.path !== undefined ||
    entry.branch !== undefined;

  if (!hasDetails) {
    return entry.url satisfies RepoYamlValue;
  }

  const obj: z.infer<typeof repoObjectEntrySchema> = {
    url: entry.url,
  };

  if (entry.description !== undefined) {
    obj.description = entry.description;
  }

  if (entry.area !== undefined) {
    obj.area = entry.area;
  }

  if (entry.path !== undefined) {
    obj.path = entry.path;
  }

  if (entry.branch !== undefined) {
    obj.branch = entry.branch;
  }

  return obj satisfies RepoYamlValue;
};

/**
 * Validate adding a candidate repository entry against the full config schema.
 */
export const validateCandidateRepoAddition = (
  config: HomeRepoConfig,
  entry: RepoEntry
) => {
  if (FORBIDDEN_REPO_NAMES.has(entry.name)) {
    throw new Error(
      `Invalid repository options:\n  - repos.${entry.name}: Repository name "${entry.name}" is reserved`
    );
  }

  if (config.repos.some((existing) => existing.name === entry.name)) {
    throw new Error(
      `Repository "${entry.name}" already exists in ${CONFIG_FILENAME}.`
    );
  }

  const reposRecord: Record<string, RepoYamlValue> = {};

  for (const existing of config.repos) {
    reposRecord[existing.name] = toYamlRepoValue(existing);
  }

  reposRecord[entry.name] = toYamlRepoValue(entry);

  const result = homeRepoConfigSchema.safeParse({
    claude: config.claude,
    repos: reposRecord,
    reposDir: config.reposDir,
    skills: config.skills,
  });

  if (!result.success) {
    throw new Error(
      `Invalid repository options:\n${formatZodIssues(result.error.issues)}`
    );
  }

  return toConfigFromParsed(result.data, [
    ...config.repos.map((r) => r.name),
    entry.name,
  ]);
};

export const assertKnownAreas = (
  config: HomeRepoConfig,
  requestedAreas: readonly string[]
) => {
  if (requestedAreas.length === 0) {
    return;
  }

  const knownAreas = new Set<string>();

  for (const repo of config.repos) {
    if (repo.area !== undefined) {
      knownAreas.add(repo.area);
    }
  }

  const unknown = requestedAreas.filter((area) => !knownAreas.has(area));

  if (unknown.length > 0) {
    const available = [...knownAreas].toSorted((a, b) => a.localeCompare(b));

    const availableSuffix =
      available.length > 0
        ? ` Available areas: ${available.join(", ")}.`
        : " No areas are configured in home-repo.yaml.";

    throw new Error(
      `Unknown area(s): ${unknown.join(", ")}.${availableSuffix}`
    );
  }
};

export const assertKnownRepos = (
  config: HomeRepoConfig,
  requestedRepos: readonly string[]
) => {
  if (requestedRepos.length === 0) {
    return;
  }

  const known = new Set(config.repos.map((repo) => repo.name));
  const unknown = requestedRepos.filter((name) => !known.has(name));

  if (unknown.length > 0) {
    const available = [...known].toSorted((a, b) => a.localeCompare(b));

    const availableSuffix =
      available.length > 0
        ? ` Available repositories: ${available.join(", ")}.`
        : " No repositories are configured in home-repo.yaml.";

    throw new Error(
      `Unknown repository(ies): ${unknown.join(", ")}.${availableSuffix}`
    );
  }
};

export const getRepoRelativePath = (
  config: HomeRepoConfig,
  repo: RepoEntry
) => {
  const subPath = repo.path ?? repo.name;

  return normalizeRelativePosixPath(
    path.posix.join(toPosixPath(config.reposDir), toPosixPath(subPath))
  );
};

export const createDefaultConfig = (options?: { enableClaude?: boolean }) =>
  parseConfig({
    claude: options?.enableClaude === false ? false : "pointer",
    repos: {},
  });

export const renderInitialConfigYaml = (options?: {
  enableClaude?: boolean;
}) => {
  const enableClaude = options?.enableClaude ?? true;

  if (!enableClaude) {
    return "claude: false\nrepos: {}\n";
  }

  return "repos: {}\n";
};

const hasLegacyRepoHint = (doc: YAML.Document.Parsed) => {
  const reposNode = doc.get("repos", true);

  if (YAML.isSeq(reposNode)) {
    return reposNode.items.some((item) => YAML.isMap(item) && item.has("hint"));
  }

  if (YAML.isMap(reposNode)) {
    return reposNode.items.some(
      (pair) => YAML.isMap(pair.value) && pair.value.has("hint")
    );
  }

  return false;
};

const collectLegacyConfigHints = (doc: YAML.Document.Parsed) => {
  if (!YAML.isMap(doc.contents)) {
    return [];
  }

  const hints: string[] = [];

  if (doc.has("version")) {
    hints.push('Remove "version" (no longer needed).');
  }

  if (doc.has("settings")) {
    hints.push(
      'Remove "settings" and move "settings.reposDir" to top-level "reposDir" (areasDir, progressiveDisclosureThreshold, and concurrency now use conventions/CLI flags).'
    );
  }

  if (doc.has("agentFiles")) {
    hints.push(
      'Replace "agentFiles.claude" with top-level "claude: pointer | mirror | symlink | false" and remove "agentFiles" (primary doc is fixed to AGENTS.md).'
    );
  }

  if (doc.has("areas")) {
    hints.push(
      'Remove "areas" (areas are derived from each repo\'s "area" field; keep custom area notes outside generated markers in AGENTS.md).'
    );
  }

  const skillsNode = doc.get("skills", true);

  if (
    YAML.isMap(skillsNode) &&
    (skillsNode.has("source") || skillsNode.has("gitignoreTargets"))
  ) {
    hints.push(
      'Remove "skills.source" and "skills.gitignoreTargets" (fixed to "skills" and auto-gitignored).'
    );
  }

  const reposNode = doc.get("repos", true);

  if (YAML.isSeq(reposNode)) {
    hints.push(
      'Convert "repos" from a list to a map keyed by repo name (e.g. "repos:\\n  my-app: git@..." or "repos:\\n  my-app:\\n    url: git@...").'
    );
  }

  if (hasLegacyRepoHint(doc)) {
    hints.push('Remove repo "hint" and merge it into "description".');
  }

  return hints;
};

const extractOrderedRepoNames = (doc: YAML.Document.Parsed) => {
  const reposNode = doc.get("repos", true);

  if (!YAML.isMap(reposNode)) {
    return null;
  }

  const names: string[] = [];

  for (const pair of reposNode.items) {
    if (YAML.isScalar(pair.key)) {
      const parsedKey = z.string().safeParse(pair.key.value);

      if (parsedKey.success) {
        names.push(parsedKey.data);
      }
    }
  }

  return names;
};

const formatBulletList = (items: readonly string[]) =>
  items.map((item) => `  - ${item}`).join("\n");

export const parseConfigYaml = (rawYaml: string) => {
  const doc = YAML.parseDocument(rawYaml, { stringKeys: true });

  if (doc.errors.length > 0) {
    const errorLines = formatBulletList(doc.errors.map((e) => e.message));

    throw new Error(`Invalid ${CONFIG_FILENAME}:\n${errorLines}`);
  }

  const legacyHints = collectLegacyConfigHints(doc);

  if (legacyHints.length > 0) {
    const hintLines = formatBulletList(legacyHints);

    throw new Error(
      `Unsupported legacy ${CONFIG_FILENAME} format:\n${hintLines}\nRun "home-repo schema" to see the current schema.`
    );
  }

  const orderedRepoNames = extractOrderedRepoNames(doc);

  if (orderedRepoNames !== null) {
    const forbidden = orderedRepoNames.filter((name) =>
      FORBIDDEN_REPO_NAMES.has(name)
    );

    if (forbidden.length > 0) {
      throw new Error(
        `Invalid ${CONFIG_FILENAME}:\n  - repos: Reserved repository name(s) not allowed: ${forbidden.join(", ")}`
      );
    }
  }

  const rawParsed: unknown = doc.toJS();
  const result = homeRepoConfigSchema.safeParse(rawParsed ?? {});

  if (!result.success) {
    throw new Error(
      `Invalid ${CONFIG_FILENAME}:\n${formatZodIssues(result.error.issues)}`
    );
  }

  return toConfigFromParsed(result.data, orderedRepoNames);
};

export const loadConfig = async (rootDir: string) => {
  const configPath = path.join(rootDir, CONFIG_FILENAME);
  const raw = await readFile(configPath, "utf-8");

  return parseConfigYaml(raw);
};

export const writeInitialConfig = async (
  rootDir: string,
  options?: { enableClaude?: boolean }
) => {
  const configPath = path.join(rootDir, CONFIG_FILENAME);
  const content = renderInitialConfigYaml(options);
  await writeFile(configPath, content, "utf-8");

  return createDefaultConfig(options);
};

export const appendReposToConfigFile = async (
  rootDir: string,
  entries: readonly RepoEntry[]
) => {
  const configPath = path.join(rootDir, CONFIG_FILENAME);
  const raw = await readFile(configPath, "utf-8");
  const doc = YAML.parseDocument(raw, { stringKeys: true });

  if (doc.errors.length > 0) {
    const errorLines = formatBulletList(doc.errors.map((e) => e.message));

    throw new Error(`Invalid ${CONFIG_FILENAME}:\n${errorLines}`);
  }

  const batchNames = new Set<string>();

  for (const entry of entries) {
    if (batchNames.has(entry.name)) {
      throw new Error(
        `Duplicate repository "${entry.name}" in batch addition.`
      );
    }

    batchNames.add(entry.name);
  }

  const existingNode = doc.get("repos", true);

  if (YAML.isMap(existingNode)) {
    existingNode.flow = false;

    for (const entry of entries) {
      if (existingNode.has(entry.name)) {
        throw new Error(
          `Repository "${entry.name}" already exists in ${CONFIG_FILENAME}.`
        );
      }

      existingNode.set(entry.name, doc.createNode(toYamlRepoValue(entry)));
    }
  } else if (
    existingNode === undefined ||
    existingNode === null ||
    (YAML.isScalar(existingNode) && existingNode.value === null)
  ) {
    const nextMap = new YAML.YAMLMap();
    nextMap.flow = false;

    for (const entry of entries) {
      nextMap.set(entry.name, doc.createNode(toYamlRepoValue(entry)));
    }

    doc.set("repos", nextMap);
  } else {
    throw new Error(
      `Invalid ${CONFIG_FILENAME}:\n  - repos: Expected a YAML mapping`
    );
  }

  const nextYaml = doc.toString({ indent: 2, lineWidth: 100 });
  const validated = parseConfigYaml(nextYaml);
  await writeFile(configPath, nextYaml, "utf-8");

  return validated;
};

export const appendRepoToConfigFile = async (
  rootDir: string,
  entry: RepoEntry
) => await appendReposToConfigFile(rootDir, [entry]);

export const removeRepoFromConfigFile = async (
  rootDir: string,
  name: string
) => {
  const configPath = path.join(rootDir, CONFIG_FILENAME);
  const raw = await readFile(configPath, "utf-8");
  const doc = YAML.parseDocument(raw, { stringKeys: true });
  const reposNode = doc.get("repos", true);

  if (!YAML.isMap(reposNode) || !reposNode.has(name)) {
    throw new Error(`Repository "${name}" not found in ${CONFIG_FILENAME}.`);
  }

  reposNode.delete(name);

  if (reposNode.items.length === 0) {
    reposNode.flow = true;
  }

  const nextYaml = doc.toString({ indent: 2, lineWidth: 100 });
  const validated = parseConfigYaml(nextYaml);
  await writeFile(configPath, nextYaml, "utf-8");

  return validated;
};
