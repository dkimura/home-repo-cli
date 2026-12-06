import { describe, expect, spyOn, test } from "bun:test";
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { z } from "zod/v4";

import { runAdd } from "../src/commands/add.ts";
import { runInit } from "../src/commands/init.ts";
import { collectPreflightReport } from "../src/commands/preflight.ts";
import { runRemove } from "../src/commands/remove.ts";
import { runSchema } from "../src/commands/schema.ts";
import { collectStatus, runStatus } from "../src/commands/status.ts";
import { runSync } from "../src/commands/sync.ts";
import { loadConfig } from "../src/core/config.ts";
import { isGitRepo, runGit } from "../src/core/git.ts";
import { createSeededBareRepo } from "./helpers/git.fixture.ts";

const pathExists = async (target: string) => {
  try {
    await access(target);

    return true;
  } catch {
    return false;
  }
};

const captureError = async <T>(fn: () => Promise<T>) => {
  try {
    await fn();

    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

const captureLogs = async (fn: () => Promise<void>) => {
  const logSpy = spyOn(console, "log");

  try {
    await fn();

    return logSpy.mock.calls
      .map((call) => call.map(String).join(" "))
      .join("\n");
  } finally {
    logSpy.mockRestore();
  }
};

const jsonSchemaDocumentValidator = z.object({
  additionalProperties: z.boolean(),
  type: z.string(),
});

describe("command safety and coverage", () => {
  test("init refuses overwrite without --force, overwrites with --force, and pre-validates markers before creating home-repo.yaml", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "home-repo-init-cov-"));

    try {
      await writeFile(
        path.join(tmpDir, "AGENTS.md"),
        "# Broken\n<!-- home-repo:other-repos:start -->\n",
        "utf-8"
      );

      const brokenErr = await captureError(async () => {
        await runInit({ claude: false, cwd: tmpDir });
      });

      expect(brokenErr).toContain("Malformed agent doc markers");
      expect(await pathExists(path.join(tmpDir, "home-repo.yaml"))).toBe(false);
      expect(await pathExists(path.join(tmpDir, "skills"))).toBe(false);

      await writeFile(path.join(tmpDir, "AGENTS.md"), "# Clean\n", "utf-8");
      await runInit({ claude: false, cwd: tmpDir });

      const overwriteErr = await captureError(async () => {
        await runInit({ claude: true, cwd: tmpDir });
      });

      expect(overwriteErr).toContain("Use --force to overwrite");

      await runInit({ claude: true, cwd: tmpDir, force: true });
      const config = await loadConfig(tmpDir);
      expect(config.claude).toBe("pointer");
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("add pre-validates docs/gitignore before cloning or mutating config and redacts credentials in logs", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "home-repo-add-cov-"));

    try {
      const remotesDir = path.join(sandbox, "remotes");
      const homeDir = path.join(sandbox, "my-home");
      await mkdir(remotesDir, { recursive: true });
      await mkdir(homeDir, { recursive: true });

      const bareDir = await createSeededBareRepo(remotesDir, "svc-a");
      await runInit({ claude: false, cwd: homeDir });

      await writeFile(
        path.join(homeDir, ".gitignore"),
        "# home-repo:start\nrepos/\n",
        "utf-8"
      );

      const addErr = await captureError(async () => {
        await runAdd(bareDir, { cwd: homeDir, sync: true });
      });

      expect(addErr).toContain("Malformed .gitignore markers");
      expect(await pathExists(path.join(homeDir, "repos/svc-a"))).toBe(false);
      const configBefore = await loadConfig(homeDir);
      expect(configBefore.repos).toHaveLength(0);

      const output = await captureLogs(async () => {
        await runAdd("https://user:supersecret@example.com/org/private.git", {
          cwd: homeDir,
          sync: false,
        });
      });

      expect(output).toContain("https://example.com/org/private.git");
      expect(output).not.toContain("supersecret");
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("remove without --delete-files updates manifest and docs while keeping local repository", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "home-repo-rm-keep-"));

    try {
      const remotesDir = path.join(sandbox, "remotes");
      const homeDir = path.join(sandbox, "my-home");
      await mkdir(remotesDir, { recursive: true });
      await mkdir(homeDir, { recursive: true });

      const bareDir = await createSeededBareRepo(remotesDir, "keep-svc");
      await runInit({ claude: false, cwd: homeDir });
      await runAdd(bareDir, { cwd: homeDir, sync: true });

      await runRemove("keep-svc", { cwd: homeDir });

      const configAfter = await loadConfig(homeDir);
      expect(configAfter.repos).toHaveLength(0);
      expect(await isGitRepo(path.join(homeDir, "repos/keep-svc"))).toBe(true);
      expect(
        await readFile(path.join(homeDir, "AGENTS.md"), "utf-8")
      ).not.toContain("keep-svc");
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("status renders gone upstream, error branch '-', error details, and --dirty-only", async () => {
    const sandbox = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-status-cov-")
    );

    try {
      const remotesDir = path.join(sandbox, "remotes");
      const homeDir = path.join(sandbox, "my-home");
      await mkdir(remotesDir, { recursive: true });
      await mkdir(homeDir, { recursive: true });

      const bareA = await createSeededBareRepo(remotesDir, "gone-svc");
      const bareB = await createSeededBareRepo(remotesDir, "dirty-svc");
      const bareC = await createSeededBareRepo(remotesDir, "broken-svc");

      await runInit({ claude: false, cwd: homeDir });
      await runAdd(bareA, { cwd: homeDir, sync: true });
      await runAdd(bareB, { cwd: homeDir, sync: true });
      await runAdd(bareC, { cwd: homeDir, sync: true });

      const goneDir = path.join(homeDir, "repos/gone-svc");
      await runGit(["checkout", "-b", "feature/tmp"], goneDir);
      await runGit(["push", "-u", "origin", "feature/tmp"], goneDir);
      await runGit(["push", "origin", "--delete", "feature/tmp"], goneDir);
      await runGit(["fetch", "--prune"], goneDir);

      await writeFile(
        path.join(homeDir, "repos/dirty-svc/dirty.txt"),
        "changed\n",
        "utf-8"
      );
      await writeFile(
        path.join(homeDir, "repos/broken-svc/.git/HEAD"),
        "corrupted\n",
        "utf-8"
      );

      const tableOut = await captureLogs(async () => {
        await runStatus({ cwd: homeDir });
      });

      expect(tableOut).toContain("gone-svc");
      expect(tableOut).toContain("gone");
      expect(tableOut).toContain("broken-svc");
      expect(tableOut).not.toContain("(detached)");
      expect(tableOut).toContain("Errors:");
      expect(tableOut).toContain("- broken-svc:");

      const dirtyReport = await collectStatus({
        cwd: homeDir,
        dirtyOnly: true,
      });

      expect(dirtyReport.repos.map((r) => r.name)).toEqual(["dirty-svc"]);
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("preflight captures malformed docs errors and git unpushed errors inside the report without throwing", async () => {
    const sandbox = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-preflight-cov-")
    );

    try {
      const remotesDir = path.join(sandbox, "remotes");
      const homeDir = path.join(sandbox, "my-home");
      await mkdir(remotesDir, { recursive: true });
      await mkdir(homeDir, { recursive: true });

      const bareDir = await createSeededBareRepo(remotesDir, "corrupt-svc");
      await runInit({ claude: false, cwd: homeDir });
      await runAdd(bareDir, { cwd: homeDir, sync: true });

      await writeFile(
        path.join(homeDir, "repos/corrupt-svc/.git/HEAD"),
        "corrupted\n",
        "utf-8"
      );
      await writeFile(
        path.join(homeDir, "AGENTS.md"),
        "# Broken\n<!-- home-repo:other-repos:start -->\n",
        "utf-8"
      );

      const report = await collectPreflightReport({
        cwd: homeDir,
        fetch: false,
      });

      expect(report.ok).toBe(false);

      const docsCheck = report.checks.find((c) => c.target === "docs");
      expect(docsCheck?.severity).toBe("error");
      expect(docsCheck?.reasons[0]).toContain("Malformed agent doc markers");

      const repoCheck = report.checks.find((c) => c.target === "corrupt-svc");
      expect(repoCheck?.severity).toBe("error");
      expect(
        repoCheck?.reasons.some((r) => r.includes("git unpushed check error"))
      ).toBe(true);
      expect(
        repoCheck?.reasons.some((r) => r.includes("has unpushed local commits"))
      ).toBe(false);
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("sync supports --no-prune, scope flags, and redacts credentials in dry-run output", async () => {
    const sandbox = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-sync-cov-")
    );

    try {
      const homeDir = path.join(sandbox, "my-home");
      await mkdir(homeDir, { recursive: true });
      await runInit({ claude: false, cwd: homeDir });

      await runAdd("https://user:topsecret@example.com/org/secret-repo.git", {
        cwd: homeDir,
        sync: false,
      });

      const dryRunSummary = await runSync({
        cwd: homeDir,
        dryRun: true,
        reposOnly: true,
      });

      expect(dryRunSummary.repos[0]?.detail).toBe(
        "https://example.com/org/secret-repo.git"
      );
      expect(dryRunSummary.docsChanged).toBe(0);

      const docsOnlySummary = await runSync({
        cwd: homeDir,
        docsOnly: true,
      });

      expect(docsOnlySummary.repos).toHaveLength(0);
      expect(docsOnlySummary.docsChanged).toBeGreaterThan(0);

      const skillDir = path.join(homeDir, "skills/ephemeral");
      await mkdir(skillDir, { recursive: true });
      await writeFile(
        path.join(skillDir, "SKILL.md"),
        "---\nname: ephemeral\ndescription: Temporary skill\n---\n# Hi\n",
        "utf-8"
      );

      await runSync({ cwd: homeDir, skillsOnly: true });
      const linkedPath = path.join(homeDir, ".claude/skills/ephemeral");
      const firstLinkStat = await lstat(linkedPath);
      expect(firstLinkStat.isSymbolicLink()).toBe(true);

      await rm(skillDir, { force: true, recursive: true });

      await runSync({ cwd: homeDir, prune: false, skillsOnly: true });
      const preservedLinkStat = await lstat(linkedPath);
      expect(preservedLinkStat.isSymbolicLink()).toBe(true);

      await runSync({ cwd: homeDir, prune: true, skillsOnly: true });
      expect(await pathExists(linkedPath)).toBe(false);
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("schema resolves relative --out against cwd and writes valid JSON Schema", async () => {
    const tmpDir = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-schema-cov-")
    );

    try {
      await runSchema({ cwd: tmpDir, out: "nested/home-repo.schema.json" });

      const written = await readFile(
        path.join(tmpDir, "nested/home-repo.schema.json"),
        "utf-8"
      );

      const parsed = jsonSchemaDocumentValidator.parse(JSON.parse(written));
      expect(parsed.additionalProperties).toBe(false);
      expect(parsed.type).toBe("object");
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("add and sync resolve relative local repository sources against physical cwd and reject missing traversal segments in cwd", async () => {
    const sandbox = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-rel-source-")
    );

    try {
      const dataDir = path.join(sandbox, "data");
      const launchDir = path.join(sandbox, "launch");
      const homeDir = path.join(dataDir, "home");
      await mkdir(homeDir, { recursive: true });
      await mkdir(launchDir, { recursive: true });

      const dataBare = await createSeededBareRepo(dataDir, "remote");
      await createSeededBareRepo(launchDir, "remote");
      const launchLink = path.join(launchDir, "link");
      await symlink(homeDir, launchLink);

      await runInit({ claude: false, cwd: homeDir });

      await runAdd("../remote.git", {
        cwd: launchLink,
        name: "direct-local",
        sync: true,
      });

      await runAdd("../remote.git", {
        cwd: launchLink,
        name: "deferred-local",
        sync: false,
      });

      const syncSummary = await runSync({
        cwd: launchLink,
        reposOnly: true,
      });

      expect(syncSummary.hasErrors).toBe(false);
      expect(
        syncSummary.repos.find((r) => r.name === "deferred-local")?.action
      ).toBe("cloned");

      const realDataBare = await realpath(dataBare);
      const config = await loadConfig(homeDir);
      expect(config.repos.find((r) => r.name === "direct-local")?.url).toBe(
        realDataBare
      );
      expect(config.repos.find((r) => r.name === "deferred-local")?.url).toBe(
        realDataBare
      );

      const missingCwdErr = await captureError(async () => {
        await runRemove("direct-local", {
          cwd: `${homeDir}${path.sep}missing${path.sep}..`,
        });
      });

      expect(missingCwdErr).toContain("Working directory does not exist");
      const configAfterFailedRemove = await loadConfig(homeDir);
      expect(configAfterFailedRemove.repos).toHaveLength(2);
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("symlink + '..' in origin URL and --cwd resolve through the filesystem without deleting wrong checkout or mutating wrong Home Repo", async () => {
    const sandbox = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-symlink-dotdot-")
    );

    try {
      const homeA = path.join(sandbox, "a");
      const homeB = path.join(sandbox, "b");
      const homeBSub = path.join(homeB, "sub");
      const otherDir = path.join(sandbox, "other");
      const otherNested = path.join(otherDir, "nested");

      await mkdir(homeA, { recursive: true });
      await mkdir(homeBSub, { recursive: true });
      await mkdir(otherNested, { recursive: true });

      await runInit({ claude: false, cwd: homeA });
      await runInit({ claude: false, cwd: homeB });
      await runAdd("https://example.com/victim.git", {
        cwd: homeA,
        name: "victim",
        sync: false,
      });

      await symlink(homeBSub, path.join(homeA, "link"));

      const statusViaLink = await collectStatus({
        cwd: path.join(homeA, "link"),
      });

      expect(statusViaLink.rootDir).toBe(await realpath(homeB));

      const wrongHomeRemoveErr = await captureError(async () => {
        await runRemove("victim", {
          cwd: `${homeA}${path.sep}link${path.sep}..`,
        });
      });

      expect(wrongHomeRemoveErr).toContain('Repository "victim" not found');
      const configA = await loadConfig(homeA);
      expect(configA.repos.map((r) => r.name)).toEqual(["victim"]);

      const homeBare = await createSeededBareRepo(homeB, "remote");
      const otherBare = await createSeededBareRepo(otherDir, "remote");
      await symlink(otherNested, path.join(homeB, "jump"));

      await runAdd(homeBare, {
        cwd: homeB,
        name: "item",
        sync: true,
      });

      await runGit(
        ["remote", "set-url", "origin", "../../jump/../remote.git"],
        path.join(homeB, "repos/item")
      );

      const preflight = await collectPreflightReport({
        cwd: homeB,
        fetch: false,
      });

      expect(preflight.ok).toBe(false);

      const removeMismatchErr = await captureError(async () => {
        await runRemove("item", { cwd: homeB, deleteFiles: true });
      });

      expect(removeMismatchErr).toContain("origin mismatch");
      expect(await isGitRepo(path.join(homeB, "repos/item"))).toBe(true);

      await runAdd("./jump/../remote.git", {
        cwd: homeB,
        name: "via-jump",
        sync: true,
      });

      const configB = await loadConfig(homeB);
      expect(configB.repos.find((r) => r.name === "via-jump")?.url).toBe(
        await realpath(otherBare)
      );
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("redacts remote credentials in relative origin mismatches, rejects unresolved '..' sources, and preserves symlinked repo names", async () => {
    const sandbox = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-r4-regressions-")
    );

    try {
      const homeDir = path.join(sandbox, "home");
      await mkdir(homeDir, { recursive: true });

      const backendBare = await createSeededBareRepo(sandbox, "backend");
      const homeBare = await createSeededBareRepo(homeDir, "remote");
      await symlink(backendBare, path.join(homeDir, "alias.git"));

      await runInit({ claude: false, cwd: homeDir });

      await runAdd("./alias.git", { cwd: homeDir, sync: true });
      expect(await isGitRepo(path.join(homeDir, "repos/alias"))).toBe(true);
      const configAfterAlias = await loadConfig(homeDir);
      expect(configAfterAlias.repos.find((r) => r.name === "alias")?.url).toBe(
        await realpath(backendBare)
      );

      const badAddErr = await captureError(async () => {
        await runAdd("./missing/../remote.git", {
          cwd: homeDir,
          name: "bad-rel",
          sync: true,
        });
      });

      expect(badAddErr).not.toBeNull();
      expect(await isGitRepo(path.join(homeDir, "repos/bad-rel"))).toBe(false);

      await runAdd(homeBare, {
        cwd: homeDir,
        name: "guarded",
        sync: true,
      });

      await runGit(
        ["remote", "set-url", "origin", "../../missing/../remote.git"],
        path.join(homeDir, "repos/guarded")
      );

      const guardedRmErr = await captureError(async () => {
        await runRemove("guarded", { cwd: homeDir, deleteFiles: true });
      });

      expect(guardedRmErr).toContain("origin mismatch");
      expect(await isGitRepo(path.join(homeDir, "repos/guarded"))).toBe(true);

      const otherDir = path.join(sandbox, "other");
      const otherNested = path.join(otherDir, "nested");
      await mkdir(otherNested, { recursive: true });
      await createSeededBareRepo(otherDir, "remote");
      await symlink(otherNested, path.join(homeDir, "jump"));

      await runGit(
        ["remote", "set-url", "origin", `file://${homeDir}/jump/../remote.git`],
        path.join(homeDir, "repos/guarded")
      );

      const fileUrlPreflight = await collectPreflightReport({
        cwd: homeDir,
        fetch: false,
      });

      expect(fileUrlPreflight.ok).toBe(false);

      const fileUrlRmErr = await captureError(async () => {
        await runRemove("guarded", { cwd: homeDir, deleteFiles: true });
      });

      expect(fileUrlRmErr).toContain("origin mismatch");
      expect(await isGitRepo(path.join(homeDir, "repos/guarded"))).toBe(true);

      const trailingSpaceBare = await createSeededBareRepo(
        homeDir,
        "remote-space"
      );

      const spaceDir = path.join(homeDir, "remote.git ");
      await mkdir(spaceDir, { recursive: true });
      await rm(spaceDir, { force: true, recursive: true });
      await symlink(trailingSpaceBare, spaceDir);

      await runGit(
        ["remote", "set-url", "origin", `file://${homeDir}/remote.git%20`],
        path.join(homeDir, "repos/guarded")
      );

      const spaceRmErr = await captureError(async () => {
        await runRemove("guarded", { cwd: homeDir, deleteFiles: true });
      });

      expect(spaceRmErr).toContain("origin mismatch");
      expect(await isGitRepo(path.join(homeDir, "repos/guarded"))).toBe(true);

      await runGit(
        ["remote", "set-url", "origin", `${homeDir}/remote.git `],
        path.join(homeDir, "repos/guarded")
      );

      const literalSpaceRmErr = await captureError(async () => {
        await runRemove("guarded", { cwd: homeDir, deleteFiles: true });
      });

      expect(literalSpaceRmErr).toContain("origin mismatch");
      expect(await isGitRepo(path.join(homeDir, "repos/guarded"))).toBe(true);

      await runAdd("./remote.git ", {
        cwd: homeDir,
        name: "literal-space",
        sync: true,
      });

      const spaceConfig = await loadConfig(homeDir);
      expect(
        spaceConfig.repos.find((r) => r.name === "literal-space")?.url
      ).toBe(await realpath(spaceDir));

      const fileBare = await createSeededBareRepo(sandbox, "file-transport");
      const fileUrl = `file://${fileBare}`;
      await runAdd(fileUrl, { cwd: homeDir, name: "file-svc", sync: false });

      const fileSyncSummary = await runSync({ cwd: homeDir, reposOnly: true });
      expect(
        fileSyncSummary.repos.find((r) => r.name === "file-svc")?.action
      ).toBe("cloned");

      const fileConfig = await loadConfig(homeDir);
      expect(fileConfig.repos.find((r) => r.name === "file-svc")?.url).toBe(
        fileUrl
      );

      await writeFile(
        path.join(homeDir, "home-repo.yaml"),
        `claude: false
repos:
  secret-svc: https://alice:supersecret@example.com/org/repo.git?token=leakme
`,
        "utf-8"
      );

      const secretCloneDir = path.join(homeDir, "repos/secret-svc");
      await mkdir(secretCloneDir, { recursive: true });
      await runGit(["init"], secretCloneDir);
      await runGit(
        ["remote", "add", "origin", "../../remote.git"],
        secretCloneDir
      );

      const syncSummary = await runSync({ cwd: homeDir, reposOnly: true });
      expect(syncSummary.hasErrors).toBe(true);
      const detail = syncSummary.repos[0]?.detail ?? "";
      expect(detail).toContain("https://example.com/org/repo.git");
      expect(detail).not.toContain("supersecret");
      expect(detail).not.toContain("leakme");
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test.skipIf(process.platform === "win32")(
    "preserves literal trailing carriage return in local Git origin paths",
    async () => {
      const sandbox = await mkdtemp(
        path.join(os.tmpdir(), "home-repo-cr-origin-")
      );

      try {
        const homeDir = path.join(sandbox, "home");
        await mkdir(homeDir, { recursive: true });

        const barePlain = await createSeededBareRepo(homeDir, "remote");
        const bareCrSeed = await createSeededBareRepo(sandbox, "remote-cr");
        const bareCr = path.join(homeDir, "remote.git\r");
        await symlink(bareCrSeed, bareCr);

        await runInit({ claude: false, cwd: homeDir });
        await runAdd(barePlain, {
          cwd: homeDir,
          name: "item",
          sync: true,
        });

        await runGit(
          ["remote", "set-url", "origin", bareCr],
          path.join(homeDir, "repos/item")
        );

        const preflight = await collectPreflightReport({
          cwd: homeDir,
          fetch: false,
        });

        expect(preflight.ok).toBe(false);

        const rmErr = await captureError(async () => {
          await runRemove("item", { cwd: homeDir, deleteFiles: true });
        });

        expect(rmErr).toContain("origin mismatch");
        expect(await isGitRepo(path.join(homeDir, "repos/item"))).toBe(true);
      } finally {
        await rm(sandbox, { force: true, recursive: true });
      }
    }
  );
});
