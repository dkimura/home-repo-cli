import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import YAML from "yaml";
import { z } from "zod/v4";

import {
  CONFIG_FILENAME,
  isSafeRelativePath,
  toPosixPath,
} from "../utils/paths.ts";

const safeRelativePathSchema = z
  .string()
  .min(1)
  .refine((val) => isSafeRelativePath(val), {
    message:
      "Must be a safe relative path (no absolute paths or '..' segments)",
  });

const areaKeySchema = z
  .string()
  .min(1)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u, {
    message:
      "Area name must contain only alphanumeric characters, '.', '_', or '-'",
  });

export const repoEntrySchema = z.strictObject({
  area: areaKeySchema.optional(),
  branch: z
    .string()
    .min(1)
    .refine((val) => !val.startsWith("-"), {
      message: "Branch name must not start with '-'",
    })
    .optional(),
  description: z.string().optional(),
  hint: z.string().optional(),
  name: z.string().min(1),
  path: safeRelativePathSchema.optional(),
  url: z.string().min(1),
});

export const areaConfigSchema = z.strictObject({
  description: z.string().optional(),
});

const DEFAULT_AREAS_DIR = "docs/areas";
const DEFAULT_CLAUDE_SKILLS_DIR = ".claude/skills";
const DEFAULT_AGENTS_SKILLS_DIR = ".agents/skills";

export const settingsSchema = z.strictObject({
  areasDir: safeRelativePathSchema.default(DEFAULT_AREAS_DIR),
  concurrency: z.number().int().min(1).max(32).default(4),
  progressiveDisclosureThreshold: z.number().int().min(1).default(20),
  reposDir: safeRelativePathSchema.default("repos"),
});

export const claudeFileSchema = z.strictObject({
  enabled: z.boolean().default(true),
  mode: z.enum(["pointer", "mirror", "symlink"]).default("pointer"),
});

export const agentFilesSchema = z.strictObject({
  claude: claudeFileSchema.default({ enabled: true, mode: "pointer" }),
  primary: safeRelativePathSchema.default("AGENTS.md"),
});

export const skillsConfigSchema = z.strictObject({
  gitignoreTargets: z.boolean().default(true),
  mode: z.enum(["symlink", "copy"]).default("symlink"),
  source: safeRelativePathSchema.default("skills"),
  targets: z
    .array(safeRelativePathSchema)
    .default([DEFAULT_CLAUDE_SKILLS_DIR, DEFAULT_AGENTS_SKILLS_DIR]),
});

export const homeRepoConfigSchema = z
  .strictObject({
    agentFiles: agentFilesSchema.default({
      claude: { enabled: true, mode: "pointer" },
      primary: "AGENTS.md",
    }),
    areas: z.record(areaKeySchema, areaConfigSchema).default({}),
    repos: z.array(repoEntrySchema).default([]),
    settings: settingsSchema.default({
      areasDir: DEFAULT_AREAS_DIR,
      concurrency: 4,
      progressiveDisclosureThreshold: 20,
      reposDir: "repos",
    }),
    skills: skillsConfigSchema.default({
      gitignoreTargets: true,
      mode: "symlink",
      source: "skills",
      targets: [DEFAULT_CLAUDE_SKILLS_DIR, DEFAULT_AGENTS_SKILLS_DIR],
    }),
    version: z.literal(1).default(1),
  })
  .check((ctx) => {
    const config = ctx.value;
    const seenNames = new Set<string>();
    const seenPaths = new Set<string>();

    for (const [index, repo] of config.repos.entries()) {
      if (seenNames.has(repo.name)) {
        ctx.issues.push({
          code: "custom",
          input: repo.name,
          message: `Duplicate repository name: "${repo.name}"`,
          path: ["repos", index, "name"],
        });
      }

      seenNames.add(repo.name);

      const relPath = toPosixPath(repo.path ?? repo.name);

      if (!isSafeRelativePath(relPath)) {
        ctx.issues.push({
          code: "custom",
          input: relPath,
          message: `Invalid repository path derived from "${relPath}"`,
          path: ["repos", index, repo.path === undefined ? "name" : "path"],
        });
      }

      if (seenPaths.has(relPath)) {
        ctx.issues.push({
          code: "custom",
          input: relPath,
          message: `Duplicate repository target path: "${relPath}"`,
          path: ["repos", index, "path"],
        });
      }

      seenPaths.add(relPath);
    }
  });

export const generateConfigJsonSchema = () =>
  z.toJSONSchema(homeRepoConfigSchema, {
    io: "input",
    target: "draft-2020-12",
  });

export const assertKnownAreas = (
  config: HomeRepoConfig,
  requestedAreas: readonly string[]
) => {
  if (requestedAreas.length === 0) {
    return;
  }

  const knownAreas = new Set<string>(Object.keys(config.areas));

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

export type RepoEntry = z.infer<typeof repoEntrySchema>;

export type HomeRepoConfig = z.infer<typeof homeRepoConfigSchema>;

export const getRepoRelativePath = (
  config: HomeRepoConfig,
  repo: RepoEntry
) => {
  const subPath = repo.path ?? repo.name;

  return toPosixPath(
    path.posix.join(toPosixPath(config.settings.reposDir), toPosixPath(subPath))
  );
};

export const createDefaultConfig = (options?: { enableClaude?: boolean }) =>
  homeRepoConfigSchema.parse({
    agentFiles: {
      claude: {
        enabled: options?.enableClaude ?? true,
        mode: "pointer",
      },
      primary: "AGENTS.md",
    },
    repos: [],
    version: 1,
  });

export const renderInitialConfigYaml = (options?: {
  enableClaude?: boolean;
}) => {
  const enableClaude = options?.enableClaude ?? true;

  const doc = new YAML.Document({
    version: 1,
    settings: {
      reposDir: "repos",
      areasDir: DEFAULT_AREAS_DIR,
      progressiveDisclosureThreshold: 20,
      concurrency: 4,
    },
    agentFiles: {
      primary: "AGENTS.md",
      claude: {
        enabled: enableClaude,
        mode: "pointer",
      },
    },
    skills: {
      source: "skills",
      targets: [DEFAULT_CLAUDE_SKILLS_DIR, DEFAULT_AGENTS_SKILLS_DIR],
      mode: "symlink",
      gitignoreTargets: true,
    },
    repos: [],
  });

  return doc.toString({ indent: 2, lineWidth: 100 });
};

const parseConfigYaml = (rawYaml: string) => {
  const parsed: unknown = YAML.parse(rawYaml);
  const result = homeRepoConfigSchema.safeParse(parsed ?? {});

  if (!result.success) {
    const details = result.error.issues
      .map(
        (issue) => `  - ${issue.path.join(".") || "(root)"}: ${issue.message}`
      )
      .join("\n");

    throw new Error(`Invalid ${CONFIG_FILENAME}:\n${details}`);
  }

  return result.data;
};

export const loadConfig = async (rootDir: string) => {
  const configPath = path.join(rootDir, CONFIG_FILENAME);
  const raw = await readFile(configPath, "utf-8");

  return parseConfigYaml(raw);
};

interface SerializedConfig {
  version: 1;
  settings: HomeRepoConfig["settings"];
  agentFiles: HomeRepoConfig["agentFiles"];
  skills: HomeRepoConfig["skills"];
  areas?: HomeRepoConfig["areas"];
  repos: HomeRepoConfig["repos"];
}

export const saveConfig = async (rootDir: string, config: HomeRepoConfig) => {
  const validated = homeRepoConfigSchema.parse(config);
  const configPath = path.join(rootDir, CONFIG_FILENAME);

  const ordered: SerializedConfig = {
    agentFiles: validated.agentFiles,
    repos: validated.repos,
    settings: validated.settings,
    skills: validated.skills,
    version: validated.version,
  };

  if (Object.keys(validated.areas).length > 0) {
    ordered.areas = validated.areas;
  }

  const content = YAML.stringify(ordered, {
    indent: 2,
    lineWidth: 100,
  });

  await writeFile(configPath, content, "utf-8");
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

const toOrderedRepoObject = (entry: RepoEntry) => {
  const obj: RepoEntry = {
    name: entry.name,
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

  if (entry.hint !== undefined) {
    obj.hint = entry.hint;
  }

  return obj;
};

export const appendReposToConfigFile = async (
  rootDir: string,
  entries: readonly RepoEntry[]
) => {
  const configPath = path.join(rootDir, CONFIG_FILENAME);
  const raw = await readFile(configPath, "utf-8");
  const doc = YAML.parseDocument(raw);
  const existingNode = doc.get("repos", true);

  if (YAML.isSeq(existingNode)) {
    existingNode.flow = false;

    for (const entry of entries) {
      existingNode.add(doc.createNode(toOrderedRepoObject(entry)));
    }
  } else {
    doc.set(
      "repos",
      doc.createNode(entries.map((entry) => toOrderedRepoObject(entry)))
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
  const doc = YAML.parseDocument(raw);
  const reposNode = doc.get("repos", true);

  if (!YAML.isSeq(reposNode)) {
    throw new Error(`Repository "${name}" not found in ${CONFIG_FILENAME}.`);
  }

  const index = reposNode.items.findIndex(
    (item) => YAML.isMap(item) && item.get("name") === name
  );

  if (index === -1) {
    throw new Error(`Repository "${name}" not found in ${CONFIG_FILENAME}.`);
  }

  reposNode.items.splice(index, 1);
  const nextYaml = doc.toString({ indent: 2, lineWidth: 100 });
  const validated = parseConfigYaml(nextYaml);
  await writeFile(configPath, nextYaml, "utf-8");

  return validated;
};
