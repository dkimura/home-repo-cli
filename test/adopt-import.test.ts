import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { runAdd } from "../src/commands/add.ts";
import { runAdopt, runImport } from "../src/commands/adopt.ts";
import { runInit } from "../src/commands/init.ts";
import { loadConfig } from "../src/core/config.ts";
import { cloneRepo, isGitRepo, runGit } from "../src/core/git.ts";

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

describe("adopt and import commands", () => {
  test("adopt registers unregistered git clones under reposDir and updates AGENTS.md", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "home-repo-adopt-"));

    try {
      const remotesDir = path.join(sandbox, "remotes");
      const homeDir = path.join(sandbox, "my-home");

      await mkdir(remotesDir, { recursive: true });
      await mkdir(homeDir, { recursive: true });

      const bareDir = await createSeededBareRepo(remotesDir, "stray-api");
      await runInit({ claude: false, cwd: homeDir });
      await cloneRepo(bareDir, path.join(homeDir, "repos/stray-api"));

      const preview = await runAdopt({ cwd: homeDir, dryRun: true });
      expect(preview).toHaveLength(1);
      expect(preview[0]?.action).toBe("would-adopt");
      const configAfterPreview = await loadConfig(homeDir);
      expect(configAfterPreview.repos).toHaveLength(0);

      const adopted = await runAdopt({ area: "backend", cwd: homeDir });
      expect(adopted).toHaveLength(1);
      expect(adopted[0]?.action).toBe("adopted");

      const config = await loadConfig(homeDir);
      expect(config.repos).toHaveLength(1);
      expect(config.repos[0]?.area).toBe("backend");
      expect(
        await readFile(path.join(homeDir, "AGENTS.md"), "utf-8")
      ).toContain("stray-api");
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("import scans an external directory, previews candidates, and clones into reposDir on --apply", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "home-repo-import-"));

    try {
      const remotesDir = path.join(sandbox, "remotes");
      const externalRoot = path.join(sandbox, "ghq/github.com/acme");
      const homeDir = path.join(sandbox, "my-home");

      await mkdir(remotesDir, { recursive: true });
      await mkdir(externalRoot, { recursive: true });
      await mkdir(homeDir, { recursive: true });

      const bareA = await createSeededBareRepo(remotesDir, "svc-alpha");
      const bareB = await createSeededBareRepo(remotesDir, "svc-beta");

      await cloneRepo(bareA, path.join(externalRoot, "svc-alpha"));
      await cloneRepo(bareB, path.join(externalRoot, "svc-beta"));

      await runInit({ claude: false, cwd: homeDir });

      const preview = await runImport({
        clone: true,
        cwd: homeDir,
        from: path.join(sandbox, "ghq"),
        maxDepth: 4,
      });

      expect(preview).toHaveLength(2);
      expect(preview.every((i) => i.status === "candidate")).toBe(true);
      const configAfterImportPreview = await loadConfig(homeDir);
      expect(configAfterImportPreview.repos).toHaveLength(0);

      const applied = await runImport({
        apply: true,
        area: "core",
        clone: true,
        cwd: homeDir,
        from: path.join(sandbox, "ghq"),
        maxDepth: 4,
      });

      expect(applied).toHaveLength(2);
      expect(applied.every((i) => i.status === "imported")).toBe(true);

      expect(await isGitRepo(path.join(homeDir, "repos/svc-alpha"))).toBe(true);
      expect(await isGitRepo(path.join(homeDir, "repos/svc-beta"))).toBe(true);
      const configAfterApply = await loadConfig(homeDir);
      expect(configAfterApply.repos).toHaveLength(2);
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("import recognizes SSH and HTTPS variants of the same repository as already-registered", async () => {
    const sandbox = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-import-url-norm-")
    );

    try {
      const ghqRepo = path.join(sandbox, "ghq/github.com/acme/storefront");
      const homeDir = path.join(sandbox, "my-home");

      await mkdir(ghqRepo, { recursive: true });
      await mkdir(homeDir, { recursive: true });

      await runGit(["init"], ghqRepo);
      await runGit(
        ["remote", "add", "origin", "https://github.com/acme/storefront"],
        ghqRepo
      );

      await runInit({ claude: false, cwd: homeDir });
      await runAdd("git@github.com:acme/storefront.git", {
        cwd: homeDir,
        sync: false,
      });

      const preview = await runImport({
        clone: false,
        cwd: homeDir,
        from: path.join(sandbox, "ghq"),
        maxDepth: 4,
      });

      expect(preview).toHaveLength(1);
      expect(preview[0]?.status).toBe("already-registered");
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("import --apply does not register repo in manifest when existing clone has mismatched origin", async () => {
    const sandbox = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-import-mismatch-")
    );

    try {
      const remotesDir = path.join(sandbox, "remotes");
      const ghqDir = path.join(sandbox, "ghq/org");
      const homeDir = path.join(sandbox, "my-home");

      await mkdir(remotesDir, { recursive: true });
      await mkdir(ghqDir, { recursive: true });
      await mkdir(homeDir, { recursive: true });

      const bareA = await createSeededBareRepo(remotesDir, "app");
      const bareBDir = path.join(remotesDir, "other");
      await mkdir(bareBDir, { recursive: true });
      const bareB = await createSeededBareRepo(bareBDir, "app");

      await cloneRepo(bareA, path.join(ghqDir, "app"));
      await runInit({ claude: false, cwd: homeDir });
      await cloneRepo(bareB, path.join(homeDir, "repos/app"));

      const items = await runImport({
        apply: true,
        clone: true,
        cwd: homeDir,
        from: path.join(sandbox, "ghq"),
        maxDepth: 4,
      });

      expect(items[0]?.status).toBe("failed");
      expect(items[0]?.detail).toContain("mismatched origin");
      const config = await loadConfig(homeDir);
      expect(config.repos).toHaveLength(0);
      process.exitCode = 0;
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });
});
