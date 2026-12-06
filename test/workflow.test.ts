import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { runAdd } from "../src/commands/add.ts";
import { runDocsGenerate } from "../src/commands/docs.ts";
import { runInit } from "../src/commands/init.ts";
import { runRemove } from "../src/commands/remove.ts";
import { collectStatus } from "../src/commands/status.ts";
import { runSync } from "../src/commands/sync.ts";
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

describe("home-repo end-to-end workflow", () => {
  test("init -> add -> sync -> status -> dirty pull skip -> remove", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "home-repo-e2e-"));

    try {
      const remotesDir = path.join(sandbox, "remotes");
      const homeDir = path.join(sandbox, "my-home");

      await mkdir(remotesDir, { recursive: true });
      await mkdir(homeDir, { recursive: true });

      const apiBare = await createSeededBareRepo(remotesDir, "payments-api");
      const webBare = await createSeededBareRepo(remotesDir, "storefront");

      await runInit({ claude: true, cwd: homeDir });
      expect(
        await readFile(path.join(homeDir, "CLAUDE.md"), "utf-8")
      ).toContain("@AGENTS.md");

      await runAdd(apiBare, {
        area: "billing",
        cwd: homeDir,
        desc: "Payments backend",
        sync: true,
      });

      await runAdd(webBare, {
        area: "storefront",
        cwd: homeDir,
        desc: "Web storefront",
        sync: false,
      });

      expect(await runDocsGenerate({ check: true, cwd: homeDir })).toBe(false);

      const syncSummary = await runSync({ cwd: homeDir });
      expect(syncSummary.hasErrors).toBe(false);
      expect(
        syncSummary.repos.find((r) => r.name === "payments-api")?.action
      ).toBe("fetched");
      expect(
        syncSummary.repos.find((r) => r.name === "storefront")?.action
      ).toBe("cloned");

      expect(await runDocsGenerate({ check: true, cwd: homeDir })).toBe(true);

      const report = await collectStatus({ cwd: homeDir });
      expect(report.repos).toHaveLength(2);
      expect(report.repos.every((r) => r.git.exists && !r.git.dirty)).toBe(
        true
      );
      expect(report.docsOutOfDate).toHaveLength(0);

      await writeFile(
        path.join(homeDir, "repos/storefront/dirty.txt"),
        "wip\n",
        "utf-8"
      );
      const pullSummary = await runSync({ cwd: homeDir, pull: true });
      expect(pullSummary.hasErrors).toBe(false);
      expect(
        pullSummary.repos.find((r) => r.name === "storefront")?.action
      ).toBe("skipped");
      expect(
        pullSummary.repos.find((r) => r.name === "payments-api")?.action
      ).toBe("up-to-date");

      await runRemove("storefront", {
        cwd: homeDir,
        deleteFiles: true,
        force: true,
      });
      const afterRemove = await collectStatus({ cwd: homeDir });
      expect(afterRemove.repos).toHaveLength(1);
      expect(afterRemove.repos[0]?.name).toBe("payments-api");
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });
});
