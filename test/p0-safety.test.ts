import { describe, expect, test } from "bun:test";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { runAdd } from "../src/commands/add.ts";
import { runInit } from "../src/commands/init.ts";
import { runRemove } from "../src/commands/remove.ts";
import { loadConfig } from "../src/core/config.ts";
import { runGit } from "../src/core/git.ts";

const createSeededBareRepo = async (baseDir: string, name: string) => {
  const bareDir = path.join(baseDir, `${name}.git`);
  const workDir = path.join(baseDir, `${name}-seed`);

  await mkdir(bareDir, { recursive: true });
  await runGit(["init", "--bare", bareDir]);

  await runGit(["clone", bareDir, workDir]);
  await runGit(["config", "user.email", "test@example.com"], workDir);
  await runGit(["config", "user.name", "Test User"], workDir);
  await writeFile(path.join(workDir, "README.md"), `# ${name}\n`, "utf-8");
  await runGit(["add", "README.md"], workDir);
  await runGit(["commit", "-m", "Initial commit"], workDir);
  await runGit(["push", "origin", "HEAD"], workDir);

  return bareDir;
};

const pathExists = async (target: string) => {
  try {
    await access(target);

    return true;
  } catch {
    return false;
  }
};

const captureErrorMessage = async (action: () => Promise<void>) => {
  try {
    await action();

    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

describe("P0 safety guards", () => {
  test("remove --delete-files refuses dirty and unpushed repos (including branch without upstream) unless --force", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "home-repo-rm-safe-"));

    try {
      const remotesDir = path.join(sandbox, "remotes");
      const homeDir = path.join(sandbox, "my-home");

      await mkdir(remotesDir, { recursive: true });
      await mkdir(homeDir, { recursive: true });

      const bareDir = await createSeededBareRepo(remotesDir, "service-a");
      await runInit({ claude: false, cwd: homeDir });
      await runAdd(bareDir, { cwd: homeDir, sync: true });

      const cloneDir = path.join(homeDir, "repos/service-a");
      await writeFile(path.join(cloneDir, "wip.txt"), "unsaved\n", "utf-8");

      const dirtyErr = await captureErrorMessage(async () => {
        await runRemove("service-a", { cwd: homeDir, deleteFiles: true });
      });

      expect(dirtyErr).toContain("uncommitted changes");
      expect(await pathExists(cloneDir)).toBe(true);

      await runGit(["config", "user.email", "local@example.com"], cloneDir);
      await runGit(["config", "user.name", "Local User"], cloneDir);
      await runGit(["checkout", "-b", "local-only-branch"], cloneDir);
      await runGit(["add", "wip.txt"], cloneDir);
      await runGit(["commit", "-m", "Local commit without upstream"], cloneDir);

      const unpushedErr = await captureErrorMessage(async () => {
        await runRemove("service-a", { cwd: homeDir, deleteFiles: true });
      });

      expect(unpushedErr).toContain("unpushed local commits");
      expect(await pathExists(cloneDir)).toBe(true);

      await runRemove("service-a", {
        cwd: homeDir,
        deleteFiles: true,
        force: true,
      });
      expect(await pathExists(cloneDir)).toBe(false);
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("add does not leave half-written manifest when clone fails", async () => {
    const sandbox = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-add-fail-")
    );

    try {
      const homeDir = path.join(sandbox, "my-home");
      await mkdir(homeDir, { recursive: true });
      await runInit({ claude: false, cwd: homeDir });

      const nonexistentRemote = path.join(sandbox, "missing.git");

      const addErr = await captureErrorMessage(async () => {
        await runAdd(nonexistentRemote, { cwd: homeDir, sync: true });
      });

      expect(addErr).not.toBeNull();

      const config = await loadConfig(homeDir);
      expect(config.repos).toHaveLength(0);
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });
});
