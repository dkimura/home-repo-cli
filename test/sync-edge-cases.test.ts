import { describe, expect, test } from "bun:test";
import {
  access,
  chmod,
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
import { collectDoctorReport } from "../src/commands/doctor.ts";
import { runInit } from "../src/commands/init.ts";
import { collectPreflightReport } from "../src/commands/preflight.ts";
import { collectStatus } from "../src/commands/status.ts";
import { runSync } from "../src/commands/sync.ts";
import { pullFastForward, runGit } from "../src/core/git.ts";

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

  test("detects origin mismatch across add, sync, preflight, and doctor", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "home-repo-origin-"));

    try {
      const remotesDir = path.join(sandbox, "remotes");
      const homeDir = path.join(sandbox, "my-home");

      await mkdir(remotesDir, { recursive: true });
      await mkdir(homeDir, { recursive: true });

      const repoA = await createSeededRepo(remotesDir, "repo-a");
      const repoB = await createSeededRepo(remotesDir, "repo-b");

      await runInit({ claude: false, cwd: homeDir });
      await runAdd(repoA.bareDir, { cwd: homeDir, sync: true });

      const cloneDir = path.join(homeDir, "repos/repo-a");
      await runGit(["remote", "set-url", "origin", repoB.bareDir], cloneDir);

      const syncSummary = await runSync({ cwd: homeDir });
      expect(syncSummary.hasErrors).toBe(true);
      expect(syncSummary.repos[0]?.action).toBe("failed");
      expect(syncSummary.repos[0]?.detail).toContain("origin mismatch");

      const preflight = await collectPreflightReport({
        cwd: homeDir,
        fetch: true,
      });

      expect(preflight.ok).toBe(false);
      expect(
        preflight.checks.find((c) => c.target === "repo-a")?.severity
      ).toBe("error");
      expect(
        preflight.checks
          .find((c) => c.target === "repo-a")
          ?.reasons.some((r) => r.includes("origin mismatch"))
      ).toBe(true);

      const doctor = await collectDoctorReport({ cwd: homeDir });
      expect(
        doctor.checks.find((c) => c.name === "repo-origins")?.severity
      ).toBe("warn");

      let addMismatchErr: string | null = null;

      try {
        await runAdd(repoB.bareDir, {
          cwd: homeDir,
          name: "conflict-add",
          path: "repo-a",
          sync: true,
        });
      } catch (error) {
        addMismatchErr = error instanceof Error ? error.message : String(error);
      }

      expect(addMismatchErr).toContain("Duplicate repository target path");

      await runGit(["clone", repoA.bareDir, path.join(homeDir, "repos/stray")]);

      let existingOriginErr: string | null = null;

      try {
        await runAdd(repoB.bareDir, {
          cwd: homeDir,
          name: "stray",
          sync: true,
        });
      } catch (error) {
        existingOriginErr =
          error instanceof Error ? error.message : String(error);
      }

      expect(existingOriginErr).toContain("does not match");
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("pullFastForward distinguishes up-to-date from pulled, surfaces corrupted repo as failed, and runGit enforces timeout", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "home-repo-ff-"));

    try {
      const remotesDir = path.join(sandbox, "remotes");
      const homeDir = path.join(sandbox, "my-home");

      await mkdir(remotesDir, { recursive: true });
      await mkdir(homeDir, { recursive: true });

      const svc = await createSeededRepo(remotesDir, "svc");
      await runInit({ claude: false, cwd: homeDir });
      await runAdd(svc.bareDir, { cwd: homeDir, sync: true });

      const upToDate = await runSync({ cwd: homeDir, pull: true });
      expect(upToDate.hasErrors).toBe(false);
      expect(upToDate.repos[0]?.action).toBe("up-to-date");

      const cloneDir = path.join(homeDir, "repos/svc");
      await writeFile(path.join(cloneDir, ".git/HEAD"), "corrupted\n", "utf-8");

      const failedPull = await pullFastForward(cloneDir);
      expect(failedPull.status).toBe("failed");

      const slowHelper = path.join(sandbox, "slow-upload-pack.mjs");
      await writeFile(
        slowHelper,
        `#!${process.execPath}\nsetTimeout(() => {}, 10_000);\n`,
        "utf-8"
      );
      await chmod(slowHelper, 0o755);

      let timeoutErr: string | null = null;

      try {
        await runGit(
          [
            "clone",
            "--upload-pack",
            slowHelper,
            svc.bareDir,
            path.join(sandbox, "timeout-clone"),
          ],
          undefined,
          { timeoutMs: 100 }
        );
      } catch (error) {
        timeoutErr = error instanceof Error ? error.message : String(error);
      }

      expect(timeoutErr).toContain("Command timed out after 100ms");
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("sync --pull skips non-origin upstream and pruned gone upstream instead of reporting up-to-date", async () => {
    const sandbox = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-upstream-guards-")
    );

    try {
      const remotesDir = path.join(sandbox, "remotes");
      const homeDir = path.join(sandbox, "my-home");

      await mkdir(remotesDir, { recursive: true });
      await mkdir(homeDir, { recursive: true });

      const svc = await createSeededRepo(remotesDir, "svc");
      const other = await createSeededRepo(remotesDir, "other");

      await runInit({ claude: false, cwd: homeDir });
      await runAdd(svc.bareDir, { cwd: homeDir, sync: true });

      const cloneDir = path.join(homeDir, "repos/svc");
      await runGit(["remote", "add", "upstream", other.bareDir], cloneDir);
      await runGit(["fetch", "upstream"], cloneDir);

      const { stdout: branchName } = await runGit(
        ["rev-parse", "--abbrev-ref", "HEAD"],
        cloneDir
      );

      await runGit(
        ["branch", "--set-upstream-to", `upstream/${branchName}`],
        cloneDir
      );

      const nonOriginSync = await runSync({ cwd: homeDir, pull: true });
      expect(nonOriginSync.hasErrors).toBe(false);
      expect(nonOriginSync.repos[0]?.action).toBe("skipped");
      expect(nonOriginSync.repos[0]?.detail).toContain("not on origin");

      await runGit(["checkout", "-b", "temp-feature"], cloneDir);
      await runGit(["push", "-u", "origin", "temp-feature"], cloneDir);
      await runGit(["push", "origin", "--delete", "temp-feature"], cloneDir);

      const goneSync = await runSync({ cwd: homeDir, pull: true });
      expect(goneSync.hasErrors).toBe(false);
      expect(goneSync.repos[0]?.action).toBe("skipped");
      expect(goneSync.repos[0]?.detail).toContain("upstream branch is gone");
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });
});
