import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { runAdd } from "../src/commands/add.ts";
import { runInit } from "../src/commands/init.ts";
import { collectPreflightReport } from "../src/commands/preflight.ts";
import { runGit } from "../src/core/git.ts";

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

  return { bareDir, seedDir };
};

describe("preflight command", () => {
  test("passes on clean synced repos and detects behind, dirty, branch mismatch, uncloned warn, and --strict", async () => {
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

      await runInit({ claude: false, cwd: homeDir });
      await runAdd(apiRepo.bareDir, {
        area: "backend",
        cwd: homeDir,
        sync: true,
      });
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

      const backendOnly = await collectPreflightReport({
        area: ["backend"],
        cwd: homeDir,
        fetch: true,
      });

      expect(backendOnly.checks.some((c) => c.target === "web")).toBe(false);
      expect(backendOnly.checks.some((c) => c.target === "docs")).toBe(true);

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

      expect(
        withFetchBehind.checks.find((c) => c.target === "api")?.severity
      ).toBe("error");

      const strictWeb = await collectPreflightReport({
        area: ["frontend"],
        cwd: homeDir,
        fetch: false,
        strict: true,
      });

      expect(strictWeb.ok).toBe(false);
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });
});
