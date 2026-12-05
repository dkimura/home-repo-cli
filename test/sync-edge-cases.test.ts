import { describe, expect, test } from "bun:test";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { runAdd } from "../src/commands/add.ts";
import { runDocsGenerate } from "../src/commands/docs.ts";
import { runInit } from "../src/commands/init.ts";
import { collectStatus } from "../src/commands/status.ts";
import { runSync } from "../src/commands/sync.ts";
import { runGit } from "../src/core/git.ts";

interface SeededRepo {
  bareDir: string;
  seedDir: string;
}

const createSeededRepo = async (baseDir: string, name: string) => {
  const bareDir = path.join(baseDir, `${name}.git`);
  const seedDir = path.join(baseDir, `${name}-seed`);

  await mkdir(bareDir, { recursive: true });
  await runGit(["init", "--bare", bareDir]);

  await runGit(["clone", bareDir, seedDir]);
  await runGit(["config", "user.email", "test@example.com"], seedDir);
  await runGit(["config", "user.name", "Test User"], seedDir);
  await writeFile(path.join(seedDir, "README.md"), `# ${name}\n`, "utf-8");
  await runGit(["add", "README.md"], seedDir);
  await runGit(["commit", "-m", "Initial commit"], seedDir);
  await runGit(["push", "origin", "HEAD"], seedDir);

  return { bareDir, seedDir } satisfies SeededRepo;
};

const pathExists = async (target: string) => {
  try {
    await access(target);

    return true;
  } catch {
    return false;
  }
};

describe("sync edge cases", () => {
  test("dry-run previews clone and doc updates without modifying files", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "home-repo-dryrun-"));

    try {
      const remotesDir = path.join(sandbox, "remotes");
      const homeDir = path.join(sandbox, "my-home");

      await mkdir(remotesDir, { recursive: true });
      await mkdir(homeDir, { recursive: true });

      const { bareDir } = await createSeededRepo(remotesDir, "app-a");
      await runInit({ claude: true, cwd: homeDir });
      await runAdd(bareDir, { cwd: homeDir, sync: false });

      const agentsBefore = await readFile(
        path.join(homeDir, "AGENTS.md"),
        "utf-8"
      );

      const summary = await runSync({ cwd: homeDir, dryRun: true });

      expect(summary.hasErrors).toBe(false);
      expect(summary.repos[0]?.action).toBe("would-clone");
      expect(summary.docsChanged).toBeGreaterThan(0);

      expect(await pathExists(path.join(homeDir, "repos/app-a"))).toBe(false);
      expect(await readFile(path.join(homeDir, "AGENTS.md"), "utf-8")).toBe(
        agentsBefore
      );
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("pull fast-forwards clean behind repo and safely skips diverged repo", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "home-repo-diverge-"));

    try {
      const remotesDir = path.join(sandbox, "remotes");
      const homeDir = path.join(sandbox, "my-home");

      await mkdir(remotesDir, { recursive: true });
      await mkdir(homeDir, { recursive: true });

      const cleanRepo = await createSeededRepo(remotesDir, "clean-svc");
      const divergedRepo = await createSeededRepo(remotesDir, "diverged-svc");

      await runInit({ claude: false, cwd: homeDir });
      await runAdd(cleanRepo.bareDir, { cwd: homeDir, sync: true });
      await runAdd(divergedRepo.bareDir, { cwd: homeDir, sync: true });

      await writeFile(
        path.join(cleanRepo.seedDir, "remote.txt"),
        "from-remote\n",
        "utf-8"
      );
      await runGit(["add", "remote.txt"], cleanRepo.seedDir);
      await runGit(["commit", "-m", "Remote update"], cleanRepo.seedDir);
      await runGit(["push", "origin", "HEAD"], cleanRepo.seedDir);

      await writeFile(
        path.join(divergedRepo.seedDir, "remote.txt"),
        "from-remote\n",
        "utf-8"
      );
      await runGit(["add", "remote.txt"], divergedRepo.seedDir);
      await runGit(["commit", "-m", "Remote update"], divergedRepo.seedDir);
      await runGit(["push", "origin", "HEAD"], divergedRepo.seedDir);

      const localDivergedDir = path.join(homeDir, "repos/diverged-svc");
      await runGit(
        ["config", "user.email", "local@example.com"],
        localDivergedDir
      );
      await runGit(["config", "user.name", "Local User"], localDivergedDir);
      await writeFile(
        path.join(localDivergedDir, "local.txt"),
        "local-work\n",
        "utf-8"
      );
      await runGit(["add", "local.txt"], localDivergedDir);
      await runGit(
        ["commit", "-m", "Local divergent commit"],
        localDivergedDir
      );

      const summary = await runSync({ cwd: homeDir, pull: true });
      expect(summary.hasErrors).toBe(false);
      expect(summary.repos.find((r) => r.name === "clean-svc")?.action).toBe(
        "pulled"
      );
      expect(summary.repos.find((r) => r.name === "diverged-svc")?.action).toBe(
        "skipped"
      );

      expect(
        await readFile(
          path.join(homeDir, "repos/clean-svc/remote.txt"),
          "utf-8"
        )
      ).toBe("from-remote\n");

      expect(
        await readFile(path.join(localDivergedDir, "local.txt"), "utf-8")
      ).toBe("local-work\n");
      expect(await pathExists(path.join(localDivergedDir, "remote.txt"))).toBe(
        false
      );

      const status = await collectStatus({ cwd: homeDir });

      const divergedStatus = status.repos.find(
        (r) => r.name === "diverged-svc"
      );

      expect(divergedStatus?.git.ahead).toBe(1);
      expect(divergedStatus?.git.behind).toBe(1);
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("continues syncing other repos and updates docs on partial failure", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "home-repo-partial-"));

    try {
      const remotesDir = path.join(sandbox, "remotes");
      const homeDir = path.join(sandbox, "my-home");

      await mkdir(remotesDir, { recursive: true });
      await mkdir(homeDir, { recursive: true });

      const goodRepo = await createSeededRepo(remotesDir, "good-svc");
      const missingRemote = path.join(remotesDir, "does-not-exist.git");

      await runInit({ claude: false, cwd: homeDir });
      await runAdd(missingRemote, {
        cwd: homeDir,
        name: "broken-svc",
        sync: false,
      });
      await runAdd(goodRepo.bareDir, { cwd: homeDir, sync: false });

      const summary = await runSync({ cwd: homeDir });
      expect(summary.hasErrors).toBe(true);
      expect(summary.repos.find((r) => r.name === "broken-svc")?.action).toBe(
        "failed"
      );
      expect(summary.repos.find((r) => r.name === "good-svc")?.action).toBe(
        "cloned"
      );

      expect(await pathExists(path.join(homeDir, "repos/good-svc/.git"))).toBe(
        true
      );
      expect(await runDocsGenerate({ check: true, cwd: homeDir })).toBe(true);
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("resolves Home Repo root when invoked from a nested subdirectory", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "home-repo-subdir-"));

    try {
      const remotesDir = path.join(sandbox, "remotes");
      const homeDir = path.join(sandbox, "my-home");
      const nestedDir = path.join(homeDir, "docs/nested/deep");

      await mkdir(remotesDir, { recursive: true });
      await mkdir(nestedDir, { recursive: true });

      const { bareDir } = await createSeededRepo(remotesDir, "nested-svc");
      await runInit({ claude: true, cwd: homeDir });
      await runAdd(bareDir, { cwd: nestedDir, sync: false });

      const syncSummary = await runSync({ cwd: nestedDir });
      expect(syncSummary.hasErrors).toBe(false);
      expect(syncSummary.repos[0]?.action).toBe("cloned");

      const status = await collectStatus({ cwd: nestedDir });
      expect(status.rootDir).toBe(homeDir);
      expect(status.repos).toHaveLength(1);
      expect(status.repos[0]?.git.exists).toBe(true);
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("sync --area clones only matching area repos while regenerating full AGENTS.md", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "home-repo-area-"));

    try {
      const remotesDir = path.join(sandbox, "remotes");
      const homeDir = path.join(sandbox, "my-home");

      await mkdir(remotesDir, { recursive: true });
      await mkdir(homeDir, { recursive: true });

      const billingRepo = await createSeededRepo(remotesDir, "billing-api");
      const webRepo = await createSeededRepo(remotesDir, "storefront-web");

      await runInit({ claude: false, cwd: homeDir });
      await runAdd(billingRepo.bareDir, {
        area: "billing",
        cwd: homeDir,
        sync: false,
      });
      await runAdd(webRepo.bareDir, {
        area: "storefront",
        cwd: homeDir,
        sync: false,
      });

      const summary = await runSync({ area: ["billing"], cwd: homeDir });
      expect(summary.hasErrors).toBe(false);
      expect(summary.repos).toHaveLength(1);
      expect(summary.repos[0]?.name).toBe("billing-api");

      expect(
        await pathExists(path.join(homeDir, "repos/billing-api/.git"))
      ).toBe(true);
      expect(
        await pathExists(path.join(homeDir, "repos/storefront-web/.git"))
      ).toBe(false);

      const agents = await readFile(path.join(homeDir, "AGENTS.md"), "utf-8");
      expect(agents).toContain("billing-api");
      expect(agents).toContain("storefront-web");
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });
});
