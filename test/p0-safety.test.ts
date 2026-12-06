import { describe, expect, test } from "bun:test";
import {
  access,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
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

  test("remove --delete-files blocks ignored secret files and origin mismatch unless --force, while allowing harmless ignored files", async () => {
    const sandbox = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-rm-secrets-")
    );

    try {
      const remotesDir = path.join(sandbox, "remotes");
      const homeDir = path.join(sandbox, "my-home");

      await mkdir(remotesDir, { recursive: true });
      await mkdir(homeDir, { recursive: true });

      const bareA = await createSeededBareRepo(remotesDir, "secret-svc");
      const bareB = await createSeededBareRepo(remotesDir, "other-svc");
      const bareClean = await createSeededBareRepo(remotesDir, "clean-svc");

      await runInit({ claude: false, cwd: homeDir });
      await runAdd(bareA, { cwd: homeDir, sync: true });
      await runAdd(bareClean, { cwd: homeDir, sync: true });

      const secretClone = path.join(homeDir, "repos/secret-svc");
      await writeFile(
        path.join(secretClone, ".gitignore"),
        ".env\nlocal/\nnode_modules/\n",
        "utf-8"
      );
      await runGit(["config", "user.email", "test@example.com"], secretClone);
      await runGit(["config", "user.name", "Test User"], secretClone);
      await runGit(["add", ".gitignore"], secretClone);
      await runGit(["commit", "-m", "Add gitignore"], secretClone);
      await runGit(["push", "origin", "HEAD"], secretClone);
      await mkdir(path.join(secretClone, "local"), { recursive: true });
      await writeFile(
        path.join(secretClone, "local/.env"),
        "API_KEY=supersecret\n",
        "utf-8"
      );

      const secretErr = await captureErrorMessage(async () => {
        await runRemove("secret-svc", { cwd: homeDir, deleteFiles: true });
      });

      expect(secretErr).toContain("ignored local secret/config files");
      expect(secretErr).toContain("local/.env");
      expect(await pathExists(secretClone)).toBe(true);

      await rm(path.join(secretClone, "local"), {
        force: true,
        recursive: true,
      });
      await runGit(["remote", "set-url", "origin", bareB], secretClone);

      const originErr = await captureErrorMessage(async () => {
        await runRemove("secret-svc", { cwd: homeDir, deleteFiles: true });
      });

      expect(originErr).toContain("origin mismatch");
      expect(await pathExists(secretClone)).toBe(true);

      const cleanClone = path.join(homeDir, "repos/clean-svc");
      await writeFile(
        path.join(cleanClone, ".gitignore"),
        "node_modules/\n.env.example\n",
        "utf-8"
      );
      await runGit(["config", "user.email", "test@example.com"], cleanClone);
      await runGit(["config", "user.name", "Test User"], cleanClone);
      await runGit(["add", ".gitignore"], cleanClone);
      await runGit(["commit", "-m", "Ignore deps"], cleanClone);
      await runGit(["push", "origin", "HEAD"], cleanClone);
      await mkdir(path.join(cleanClone, "node_modules/pkg"), {
        recursive: true,
      });
      await writeFile(
        path.join(cleanClone, "node_modules/pkg/index.js"),
        "module.exports = 1;\n",
        "utf-8"
      );
      await writeFile(
        path.join(cleanClone, ".env.example"),
        "API_KEY=\n",
        "utf-8"
      );

      await runRemove("clean-svc", { cwd: homeDir, deleteFiles: true });
      expect(await pathExists(cleanClone)).toBe(false);
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("remove --delete-files refuses symlink escape outside Home Repo even with --force", async () => {
    const sandbox = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-rm-symlink-")
    );

    try {
      const outsideDir = path.join(sandbox, "outside-repos");
      const externalCheckout = path.join(outsideDir, "important");
      const homeDir = path.join(sandbox, "my-home");

      await mkdir(externalCheckout, { recursive: true });
      await writeFile(
        path.join(externalCheckout, "keep.txt"),
        "do-not-delete\n",
        "utf-8"
      );
      await mkdir(homeDir, { recursive: true });
      await runInit({ claude: false, cwd: homeDir });
      await runAdd("https://example.com/important.git", {
        cwd: homeDir,
        sync: false,
      });
      await symlink(outsideDir, path.join(homeDir, "repos"));

      const escapeErr = await captureErrorMessage(async () => {
        await runRemove("important", {
          cwd: homeDir,
          deleteFiles: true,
          force: true,
        });
      });

      expect(escapeErr).toContain("outside");
      expect(await pathExists(path.join(externalCheckout, "keep.txt"))).toBe(
        true
      );
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("remove --delete-files refuses deleting checkout reached via internal symlink alias even with --force", async () => {
    const sandbox = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-rm-alias-")
    );

    try {
      const remotesDir = path.join(sandbox, "remotes");
      const homeDir = path.join(sandbox, "my-home");

      await mkdir(remotesDir, { recursive: true });
      await mkdir(homeDir, { recursive: true });

      const bareA = await createSeededBareRepo(remotesDir, "app");
      await runInit({ claude: false, cwd: homeDir });
      await runAdd(bareA, {
        cwd: homeDir,
        name: "real-app",
        path: "team/app",
        sync: true,
      });
      await runAdd(bareA, {
        cwd: homeDir,
        name: "alias-app",
        path: "alias/app",
        sync: false,
      });
      await symlink(
        path.join(homeDir, "repos/team"),
        path.join(homeDir, "repos/alias")
      );

      const aliasErr = await captureErrorMessage(async () => {
        await runRemove("alias-app", {
          cwd: homeDir,
          deleteFiles: true,
          force: true,
        });
      });

      expect(aliasErr).toContain("symlink");
      expect(await pathExists(path.join(homeDir, "repos/team/app/.git"))).toBe(
        true
      );
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });
});
