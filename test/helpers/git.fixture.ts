import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { runGit } from "../../src/core/git.ts";

export interface SeededRepo {
  bareDir: string;
  seedDir: string;
}

/**
 * Create a local bare git repository and an initial seeded clone isolated from host git config.
 */
export const createSeededRepo = async (
  baseDir: string,
  name: string,
  extraFiles: Record<string, string> = {}
) => {
  const bareDir = path.join(baseDir, `${name}.git`);
  const seedDir = path.join(baseDir, `${name}-seed`);

  await mkdir(bareDir, { recursive: true });
  await runGit(["init", "--bare", bareDir]);

  await runGit(["clone", bareDir, seedDir]);
  await runGit(["config", "user.email", "test@example.com"], seedDir);
  await runGit(["config", "user.name", "Test User"], seedDir);
  await runGit(["config", "commit.gpgsign", "false"], seedDir);
  await writeFile(path.join(seedDir, "README.md"), `# ${name}\n`, "utf-8");

  await Promise.all(
    Object.entries(extraFiles).map(async ([relPath, content]) => {
      const fullPath = path.join(seedDir, relPath);
      await mkdir(path.dirname(fullPath), { recursive: true });
      await writeFile(fullPath, content, "utf-8");
    })
  );

  await runGit(["add", "."], seedDir);
  await runGit(["commit", "-m", "Initial commit"], seedDir);
  await runGit(["push", "origin", "HEAD"], seedDir);

  return { bareDir, seedDir } satisfies SeededRepo;
};

/**
 * Create a seeded local bare git repository and return its bare repository path.
 */
export const createSeededBareRepo = async (
  baseDir: string,
  name: string,
  extraFiles: Record<string, string> = {}
) => {
  const { bareDir } = await createSeededRepo(baseDir, name, extraFiles);

  return bareDir;
};
