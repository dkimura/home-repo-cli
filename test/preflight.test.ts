import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { runAdd } from "../src/commands/add.ts";
import { runDocsGenerate } from "../src/commands/docs.ts";
import { runInit } from "../src/commands/init.ts";
import {
  collectPreflightReport,
  runPreflight,
} from "../src/commands/preflight.ts";
import { runGit } from "../src/core/git.ts";
import { createSeededRepo } from "./helpers/git.fixture.ts";

describe("preflight command", () => {
  test("passes on clean synced repos and detects dirty tree, behind remote, branch mismatch, ahead/no-upstream warnings, and --strict", async () => {
    const sandbox = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-preflight-")
    );

    try {
      const remotesDir = path.join(sandbox, "remotes");
      const homeDir = path.join(sandbox, "my-home");

      await mkdir(remotesDir, { recursive: true });
      await mkdir(homeDir, { recursive: true });

      const apiRepo = await createSeededRepo(remotesDir, "api");
      const webRepo = await createSeededRepo(remotesDir, "web");

      const { stdout: defaultBranch } = await runGit(
        ["rev-parse", "--abbrev-ref", "HEAD"],
        apiRepo.seedDir
      );

      await runInit({ claude: false, cwd: homeDir });
      await runAdd(apiRepo.bareDir, {
        area: "backend",
        branch: defaultBranch,
        cwd: homeDir,
        sync: true,
      });

      const cleanReport = await collectPreflightReport({
        cwd: homeDir,
        fetch: true,
      });

      expect(cleanReport.ok).toBe(true);
      expect(cleanReport.checks.find((c) => c.target === "api")?.severity).toBe(
        "ok"
      );
      expect(
        cleanReport.checks.find((c) => c.target === "docs")?.severity
      ).toBe("ok");
      expect(
        await runPreflight({ cwd: homeDir, fetch: false, json: true })
      ).toBe(true);

      await runAdd(webRepo.bareDir, {
        area: "frontend",
        cwd: homeDir,
        sync: false,
      });

      const unclonedReport = await collectPreflightReport({
        cwd: homeDir,
        fetch: true,
      });

      expect(unclonedReport.ok).toBe(false);
      expect(
        unclonedReport.checks.find((c) => c.target === "docs")?.severity
      ).toBe("error");
      expect(
        unclonedReport.checks.find((c) => c.target === "web")?.severity
      ).toBe("warn");

      await runDocsGenerate({ cwd: homeDir });

      const nonStrictUncloned = await collectPreflightReport({
        area: ["frontend"],
        cwd: homeDir,
        fetch: false,
      });

      expect(nonStrictUncloned.ok).toBe(true);
      expect(nonStrictUncloned.checks.map((c) => c.target)).toEqual([
        "web",
        "docs",
      ]);

      const backendOnly = await collectPreflightReport({
        area: ["backend"],
        cwd: homeDir,
        fetch: false,
      });

      expect(backendOnly.ok).toBe(true);
      expect(backendOnly.checks.map((c) => c.target)).toEqual(["api", "docs"]);

      const strictWeb = await collectPreflightReport({
        area: ["frontend"],
        cwd: homeDir,
        fetch: false,
        strict: true,
      });

      expect(strictWeb.ok).toBe(false);

      const apiCloneDir = path.join(homeDir, "repos/api");

      await writeFile(path.join(apiCloneDir, "dirty.txt"), "wip\n", "utf-8");

      const dirtyReport = await collectPreflightReport({
        area: ["backend"],
        cwd: homeDir,
        fetch: false,
      });

      expect(dirtyReport.ok).toBe(false);
      expect(
        dirtyReport.checks.find((c) => c.target === "api")?.reasons
      ).toContain("working tree is dirty");
      expect(
        await runPreflight({
          area: ["backend"],
          cwd: homeDir,
          fetch: false,
          json: true,
        })
      ).toBe(false);

      await rm(path.join(apiCloneDir, "dirty.txt"));

      await runGit(["checkout", "-b", "feature/other"], apiCloneDir);
      await writeFile(path.join(apiCloneDir, "local.txt"), "ahead\n", "utf-8");
      await runGit(["add", "local.txt"], apiCloneDir);
      await runGit(["commit", "-m", "Local feature commit"], apiCloneDir);

      const branchMismatchReport = await collectPreflightReport({
        area: ["backend"],
        cwd: homeDir,
        fetch: false,
      });

      expect(branchMismatchReport.ok).toBe(false);

      const branchReasons =
        branchMismatchReport.checks.find((c) => c.target === "api")?.reasons ??
        [];

      expect(
        branchReasons.some((reason) => reason.includes("branch mismatch"))
      ).toBe(true);
      expect(branchReasons).toContain("no upstream tracking branch");
      expect(branchReasons).toContain("has unpushed local commits");

      await runGit(["checkout", defaultBranch], apiCloneDir);
      await runGit(["branch", "-D", "feature/other"], apiCloneDir);

      await writeFile(
        path.join(apiRepo.seedDir, "next.txt"),
        "remote\n",
        "utf-8"
      );
      await runGit(["add", "next.txt"], apiRepo.seedDir);
      await runGit(["commit", "-m", "Remote commit"], apiRepo.seedDir);
      await runGit(["push", "origin", "HEAD"], apiRepo.seedDir);

      const noFetchBehind = await collectPreflightReport({
        area: ["backend"],
        cwd: homeDir,
        fetch: false,
      });

      expect(
        noFetchBehind.checks.find((c) => c.target === "api")?.severity
      ).toBe("ok");

      const withFetchBehind = await collectPreflightReport({
        area: ["backend"],
        cwd: homeDir,
        fetch: true,
      });

      expect(withFetchBehind.ok).toBe(false);
      expect(
        withFetchBehind.checks.find((c) => c.target === "api")?.severity
      ).toBe("error");
      expect(
        withFetchBehind.checks.find((c) => c.target === "api")?.reasons
      ).toContain("behind remote by 1 commit(s)");
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });
});
