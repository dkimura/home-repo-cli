import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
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
import { text } from "node:stream/consumers";

import { runAdd } from "../src/commands/add.ts";
import { runInit } from "../src/commands/init.ts";
import {
  runSkillsImport,
  runSkillsSync,
  runSkillsValidate,
} from "../src/commands/skills.ts";
import { runGit } from "../src/core/git.ts";

const CLI_ENTRY = path.resolve(import.meta.dir, "../src/index.ts");

const runCli = async (args: readonly string[], cwd: string) => {
  const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const [stdout, stderr] = await Promise.all([
    text(child.stdout),
    text(child.stderr),
    once(child, "close"),
  ]);

  return {
    stderr,
    stdout,
    exitCode: child.exitCode ?? 1,
  };
};

const pathExists = async (target: string) => {
  try {
    await access(target);

    return true;
  } catch {
    return false;
  }
};

const createRepoWithSkills = async (
  baseDir: string,
  name: string,
  skills: Record<string, string>
) => {
  const bareDir = path.join(baseDir, `${name}.git`);
  const workDir = path.join(baseDir, `${name}-seed`);

  await mkdir(bareDir, { recursive: true });
  await runGit(["init", "--bare", bareDir]);
  await runGit(["clone", bareDir, workDir]);
  await runGit(["config", "user.email", "test@example.com"], workDir);
  await runGit(["config", "user.name", "Test User"], workDir);
  await writeFile(path.join(workDir, "README.md"), `# ${name}\n`, "utf-8");

  await Promise.all(
    Object.entries(skills).map(async ([relPath, content]) => {
      const fullPath = path.join(workDir, relPath);
      await mkdir(path.dirname(fullPath), { recursive: true });
      await writeFile(fullPath, content, "utf-8");
    })
  );

  await runGit(["add", "."], workDir);
  await runGit(["commit", "-m", "Add initial skills"], workDir);
  await runGit(["push", "origin", "HEAD"], workDir);

  return bareDir;
};

describe("home-repo skills import integration", () => {
  test("imports skills from real cloned child repos, preserves child repos untouched, and integrates with validate/sync", async () => {
    const sandbox = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-skills-import-e2e-")
    );

    try {
      const remotesDir = path.join(sandbox, "remotes");
      const homeDir = path.join(sandbox, "home-repo");

      await mkdir(remotesDir, { recursive: true });
      await mkdir(homeDir, { recursive: true });

      const bareApi = await createRepoWithSkills(remotesDir, "billing-api", {
        ".claude/skills/invoice-debug/SKILL.md":
          "---\nname: invoice-debug\ndescription: Debug billing invoices\n---\n# Invoice Debug\n",
        ".claude/skills/shared-deploy/SKILL.md":
          "---\nname: shared-deploy\ndescription: Deploy service\n---\n# API Deploy\n",
      });

      const bareWeb = await createRepoWithSkills(remotesDir, "storefront-web", {
        ".agents/skills/a11y-check/SKILL.md":
          "---\nname: a11y-check\ndescription: Check accessibility\n---\n# A11y\n",
        "skills/shared-deploy/SKILL.md":
          "---\nname: shared-deploy\ndescription: Deploy service\n---\n# Web Deploy\n",
      });

      await runInit({ claude: true, cwd: homeDir });
      await runAdd(bareApi, { cwd: homeDir, sync: true });
      await runAdd(bareWeb, { cwd: homeDir, sync: true });

      const preview = await runSkillsImport({ cwd: homeDir, json: true });
      expect(preview.applied).toBe(false);
      expect(preview.hasErrors).toBe(false);
      expect(preview.scannedRepos).toEqual(["billing-api", "storefront-web"]);
      expect(preview.items).toHaveLength(4);

      const previewStatus = (dirName: string, repo: string) =>
        preview.items.find(
          (item) => item.dirName === dirName && item.repo === repo
        )?.status;

      expect(previewStatus("invoice-debug", "billing-api")).toBe("candidate");
      expect(previewStatus("a11y-check", "storefront-web")).toBe("candidate");
      expect(previewStatus("shared-deploy", "billing-api")).toBe(
        "repo-conflict"
      );
      expect(previewStatus("shared-deploy", "storefront-web")).toBe(
        "repo-conflict"
      );

      expect(await pathExists(path.join(homeDir, "skills/invoice-debug"))).toBe(
        false
      );

      const applied = await runSkillsImport({
        apply: true,
        cwd: homeDir,
        json: true,
      });

      expect(applied.applied).toBe(true);
      expect(applied.hasErrors).toBe(false);

      const appliedStatus = (dirName: string, repo: string) =>
        applied.items.find(
          (item) => item.dirName === dirName && item.repo === repo
        )?.status;

      expect(appliedStatus("invoice-debug", "billing-api")).toBe("imported");
      expect(appliedStatus("a11y-check", "storefront-web")).toBe("imported");
      expect(appliedStatus("shared-deploy", "billing-api")).toBe(
        "repo-conflict"
      );
      expect(appliedStatus("shared-deploy", "storefront-web")).toBe(
        "repo-conflict"
      );

      expect(await pathExists(path.join(homeDir, "skills/shared-deploy"))).toBe(
        false
      );

      const resolvedConflict = await runSkillsImport({
        apply: true,
        cwd: homeDir,
        json: true,
        repo: ["billing-api"],
        skill: ["shared-deploy"],
      });

      expect(resolvedConflict.items).toHaveLength(1);
      expect(resolvedConflict.items[0]?.status).toBe("imported");
      expect(
        await readFile(
          path.join(homeDir, "skills/shared-deploy/SKILL.md"),
          "utf-8"
        )
      ).toContain("# API Deploy");

      const secondPreview = await runSkillsImport({ cwd: homeDir, json: true });

      const secondStatus = (dirName: string, repo: string) =>
        secondPreview.items.find(
          (item) => item.dirName === dirName && item.repo === repo
        )?.status;

      expect(secondStatus("invoice-debug", "billing-api")).toBe("exists-same");
      expect(secondStatus("a11y-check", "storefront-web")).toBe("exists-same");
      expect(secondStatus("shared-deploy", "billing-api")).toBe("exists-same");
      expect(secondStatus("shared-deploy", "storefront-web")).toBe(
        "exists-conflict"
      );

      const valid = await runSkillsValidate({ cwd: homeDir, json: true });
      expect(valid).toBe(true);

      await runSkillsSync({ cwd: homeDir, json: true });
      expect(
        await pathExists(
          path.join(homeDir, ".claude/skills/invoice-debug/SKILL.md")
        )
      ).toBe(true);
      expect(
        await pathExists(
          path.join(homeDir, ".agents/skills/a11y-check/SKILL.md")
        )
      ).toBe(true);

      const apiGitStatus = await runGit(
        ["status", "--porcelain"],
        path.join(homeDir, "repos/billing-api")
      );

      const webGitStatus = await runGit(
        ["status", "--porcelain"],
        path.join(homeDir, "repos/storefront-web")
      );

      expect(apiGitStatus.stdout.trim()).toBe("");
      expect(webGitStatus.stdout.trim()).toBe("");
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  describe("CLI flags, output formatting, and exit codes", () => {
    const emptyResult = { exitCode: -1, stderr: "", stdout: "" };
    let sandbox = "";

    const results = {
      alphaExistsAfterApply: true,
      applyFiltered: emptyResult,
      betaExistsAfterApply: false,
      failedApplyRes: emptyResult,
      previewRes: emptyResult,
      unknownRepoRes: emptyResult,
      unmatchedSkillRes: emptyResult,
    };

    beforeAll(async () => {
      sandbox = await mkdtemp(path.join(os.tmpdir(), "home-repo-skills-cli-"));

      const remotesDir = path.join(sandbox, "remotes");
      const homeDir = path.join(sandbox, "home-repo");

      await mkdir(remotesDir, { recursive: true });
      await mkdir(homeDir, { recursive: true });

      const bareA = await createRepoWithSkills(remotesDir, "svc-a", {
        ".claude/skills/alpha-skill/SKILL.md":
          "---\nname: alpha-skill\ndescription: Alpha helper\n---\n# Alpha\n",
      });

      const bareB = await createRepoWithSkills(remotesDir, "svc-b", {
        ".agents/skills/beta-skill/SKILL.md":
          "---\nname: beta-skill\ndescription: Beta helper\n---\n# Beta\n",
      });

      await runInit({ claude: false, cwd: homeDir });
      await runAdd(bareA, { cwd: homeDir, sync: true });
      await runAdd(bareB, { cwd: homeDir, sync: true });

      results.previewRes = await runCli(["skills", "import"], homeDir);

      results.applyFiltered = await runCli(
        [
          "skills",
          "import",
          "--repo",
          "svc-a",
          "--repo",
          "svc-b",
          "--skill",
          "beta-skill",
          "--apply",
          "--json",
        ],
        homeDir
      );
      results.betaExistsAfterApply = await pathExists(
        path.join(homeDir, "skills/beta-skill")
      );
      results.alphaExistsAfterApply = await pathExists(
        path.join(homeDir, "skills/alpha-skill")
      );

      results.unknownRepoRes = await runCli(
        ["skills", "import", "--repo", "missing-repo"],
        homeDir
      );
      results.unmatchedSkillRes = await runCli(
        ["skills", "import", "--skill", "typo-skill"],
        homeDir
      );

      const homeSkillsDir = path.join(homeDir, "skills");
      await chmod(homeSkillsDir, 0o555);

      try {
        results.failedApplyRes = await runCli(
          ["skills", "import", "--skill", "alpha-skill", "--apply", "--json"],
          homeDir
        );
      } finally {
        await chmod(homeSkillsDir, 0o755);
      }
    });

    afterAll(async () => {
      if (sandbox) {
        await rm(sandbox, { force: true, recursive: true });
      }
    });

    test("CLI parses repeatable --repo/--skill flags, prints human and JSON output, and sets exit codes", () => {
      expect(results.previewRes.exitCode).toBe(0);
      expect(results.previewRes.stdout).toContain(
        "[candidate] alpha-skill <- svc-a:.claude/skills/alpha-skill"
      );
      expect(results.previewRes.stdout).toContain("Re-run with --apply");

      expect(results.applyFiltered.exitCode).toBe(0);
      const parsed: unknown = JSON.parse(results.applyFiltered.stdout);
      expect(parsed).toMatchObject({
        applied: true,
        destination: "skills",
        hasErrors: false,
        scannedRepos: ["svc-a", "svc-b"],
      });
      expect(results.betaExistsAfterApply).toBe(true);
      expect(results.alphaExistsAfterApply).toBe(false);

      expect(results.unknownRepoRes.exitCode).toBe(1);
      expect(results.unknownRepoRes.stderr).toContain(
        "Unknown repository(ies): missing-repo"
      );

      expect(results.unmatchedSkillRes.exitCode).toBe(0);
      expect(results.unmatchedSkillRes.stdout).toContain(
        "No skills matched filter(s): typo-skill."
      );

      expect(results.failedApplyRes.exitCode).toBe(1);
      const failedPayload: unknown = JSON.parse(results.failedApplyRes.stdout);
      expect(failedPayload).toMatchObject({
        applied: true,
        hasErrors: true,
      });
    });
  });
});
