import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import YAML from "yaml";
import { z } from "zod";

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

export const repoEntrySchema = z.object({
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
  tags: z.array(z.string().min(1)).optional(),
  url: z.string().min(1),
});

export const areaConfigSchema = z.object({
  description: z.string().optional(),
});

export const settingsSchema = z.object({
  areasDir: safeRelativePathSchema.default("docs/areas"),
  concurrency: z.number().int().min(1).max(32).default(4),
  progressiveDisclosureThreshold: z.number().int().min(1).default(20),
  reposDir: safeRelativePathSchema.default("repos"),
});

export const claudeFileSchema = z.object({
  enabled: z.boolean().default(true),
  mode: z.enum(["pointer", "mirror"]).default("pointer"),
});

export const agentFilesSchema = z.object({
  claude: claudeFileSchema.default({}),
  primary: safeRelativePathSchema.default("AGENTS.md"),
});

export const skillsConfigSchema = z.object({
  gitignoreTargets: z.boolean().default(true),
  mode: z.enum(["symlink", "copy"]).default("symlink"),
  source: safeRelativePathSchema.default("skills"),
  targets: z
    .array(safeRelativePathSchema)
    .default([".claude/skills", ".agents/skills"]),
});

export const homeRepoConfigSchema = z
  .object({
    agentFiles: agentFilesSchema.default({}),
    areas: z.record(areaKeySchema, areaConfigSchema).default({}),
    repos: z.array(repoEntrySchema).default([]),
    settings: settingsSchema.default({}),
    skills: skillsConfigSchema.default({}),
    version: z.literal(1).default(1),
  })
  .superRefine((config, ctx) => {
    const seenNames = new Set<string>();
    const seenPaths = new Set<string>();
    const customCode = z.ZodIssueCode.custom;

    for (const [index, repo] of config.repos.entries()) {
      if (seenNames.has(repo.name)) {
        ctx.addIssue({
          code: customCode,
          message: `Duplicate repository name: "${repo.name}"`,
          path: ["repos", index, "name"],
        });
      }

      seenNames.add(repo.name);

      const relPath = toPosixPath(repo.path ?? repo.name);

      if (!isSafeRelativePath(relPath)) {
        ctx.addIssue({
          code: customCode,
          message: `Invalid repository path derived from "${relPath}"`,
          path: ["repos", index, repo.path === undefined ? "name" : "path"],
        });
      }

      if (seenPaths.has(relPath)) {
        ctx.addIssue({
          code: customCode,
          message: `Duplicate repository target path: "${relPath}"`,
          path: ["repos", index, "path"],
        });
      }

      seenPaths.add(relPath);
    }
  });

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

export const loadConfig = async (rootDir: string) => {
  const configPath = path.join(rootDir, CONFIG_FILENAME);
  const raw = await readFile(configPath, "utf-8");
  const parsed: unknown = YAML.parse(raw);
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

export const saveConfig = async (rootDir: string, config: HomeRepoConfig) => {
  const validated = homeRepoConfigSchema.parse(config);
  const configPath = path.join(rootDir, CONFIG_FILENAME);

  const content = YAML.stringify(validated, {
    indent: 2,
    lineWidth: 100,
  });

  await writeFile(configPath, content, "utf-8");
};
