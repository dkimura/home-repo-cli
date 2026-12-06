import { describe, expect, test } from "bun:test";
import {
  chmod,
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

import { runAdd } from "../src/commands/add.ts";
import { runAdopt, runImport } from "../src/commands/adopt.ts";
import { collectDoctorReport } from "../src/commands/doctor.ts";
import { runInit } from "../src/commands/init.ts";
import { collectPreflightReport } from "../src/commands/preflight.ts";
import { runRemove } from "../src/commands/remove.ts";
import { runSync } from "../src/commands/sync.ts";
import { loadConfig } from "../src/core/config.ts";
import { cloneRepo, isGitRepo, runGit } from "../src/core/git.ts";
import { createSeededBareRepo } from "./helpers/git.fixture.ts";

const captureError = async <T>(fn: () => Promise<T>) => {
  try {
    await fn();

    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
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

      expect(preview.hasErrors).toBe(false);
      expect(preview.items).toHaveLength(2);
      expect(preview.items.every((i) => i.status === "candidate")).toBe(true);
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

      expect(applied.hasErrors).toBe(false);
      expect(applied.items).toHaveLength(2);
      expect(applied.items.every((i) => i.status === "imported")).toBe(true);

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

      expect(preview.hasErrors).toBe(false);
      expect(preview.items).toHaveLength(1);
      expect(preview.items[0]?.status).toBe("already-registered");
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

      const report = await runImport({
        apply: true,
        clone: true,
        cwd: homeDir,
        from: path.join(sandbox, "ghq"),
        maxDepth: 4,
      });

      expect(report.hasErrors).toBe(true);
      expect(report.items[0]?.status).toBe("failed");
      expect(report.items[0]?.detail).toContain("mismatched origin");
      const config = await loadConfig(homeDir);
      expect(config.repos).toHaveLength(0);
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("import --from <single-repo> works at depth 0, does not register failed clones, and flags custom path conflicts", async () => {
    const sandbox = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-import-extra-")
    );

    try {
      const remotesDir = path.join(sandbox, "remotes");
      const singleRepoDir = path.join(sandbox, "standalone-api");
      const batchDir = path.join(sandbox, "batch");
      const homeDir = path.join(sandbox, "my-home");

      await mkdir(remotesDir, { recursive: true });
      await mkdir(batchDir, { recursive: true });
      await mkdir(homeDir, { recursive: true });

      const bareSingle = await createSeededBareRepo(remotesDir, "single-api");
      await cloneRepo(bareSingle, singleRepoDir);

      await runInit({ claude: false, cwd: homeDir });

      const singleReport = await runImport({
        apply: true,
        clone: true,
        cwd: homeDir,
        from: "../standalone-api",
        maxDepth: 4,
      });

      expect(singleReport.hasErrors).toBe(false);
      expect(singleReport.items).toHaveLength(1);
      expect(singleReport.items[0]?.status).toBe("imported");
      expect(await isGitRepo(path.join(homeDir, "repos/single-api"))).toBe(
        true
      );

      await runAdd("https://example.com/custom-orig.git", {
        cwd: homeDir,
        name: "custom-alias",
        path: "taken-dir",
        sync: false,
      });

      const bareGood = await createSeededBareRepo(remotesDir, "good-svc");
      await cloneRepo(bareGood, path.join(batchDir, "good-svc"));

      const brokenSource = path.join(batchDir, "broken-svc");
      await mkdir(brokenSource, { recursive: true });
      await runGit(["init"], brokenSource);
      await runGit(
        ["remote", "add", "origin", path.join(remotesDir, "no-such-repo.git")],
        brokenSource
      );

      const collidingSource = path.join(batchDir, "taken-dir");
      await mkdir(collidingSource, { recursive: true });
      await runGit(["init"], collidingSource);
      await runGit(
        ["remote", "add", "origin", "https://example.com/taken-dir.git"],
        collidingSource
      );

      const batchReport = await runImport({
        apply: true,
        clone: true,
        cwd: homeDir,
        from: batchDir,
        maxDepth: 4,
      });

      expect(batchReport.hasErrors).toBe(true);
      expect(batchReport.items.find((i) => i.name === "good-svc")?.status).toBe(
        "imported"
      );
      expect(
        batchReport.items.find((i) => i.name === "no-such-repo")?.status
      ).toBe("failed");
      expect(
        batchReport.items.find((i) => i.name === "taken-dir")?.status
      ).toBe("name-conflict");

      const config = await loadConfig(homeDir);
      expect(config.repos.map((r) => r.name)).toEqual([
        "single-api",
        "custom-alias",
        "good-svc",
      ]);
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("adopt validates --area, skips conflicting repo names without crashing siblings, and pre-validates docs", async () => {
    const sandbox = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-adopt-extra-")
    );

    try {
      const remotesDir = path.join(sandbox, "remotes");
      const homeDir = path.join(sandbox, "my-home");

      await mkdir(remotesDir, { recursive: true });
      await mkdir(homeDir, { recursive: true });

      await runInit({ claude: false, cwd: homeDir });
      await runAdd("https://example.com/existing-svc.git", {
        cwd: homeDir,
        name: "existing-svc",
        path: "team/existing-svc",
        sync: false,
      });

      const bareConflict = await createSeededBareRepo(
        remotesDir,
        "existing-svc"
      );

      const bareFresh = await createSeededBareRepo(remotesDir, "fresh-svc");
      await cloneRepo(bareConflict, path.join(homeDir, "repos/existing-svc"));
      await cloneRepo(bareFresh, path.join(homeDir, "repos/fresh-svc"));

      const badAreaErr = await captureError(
        async () => await runAdopt({ area: "bad/area", cwd: homeDir })
      );

      expect(badAreaErr).toContain('Invalid --area "bad/area"');

      await writeFile(
        path.join(homeDir, "AGENTS.md"),
        "# Broken\n<!-- home-repo:other-repos:start -->\n",
        "utf-8"
      );

      const docErr = await captureError(
        async () => await runAdopt({ cwd: homeDir })
      );

      expect(docErr).toContain("Malformed agent doc markers");
      const configBeforeFix = await loadConfig(homeDir);
      expect(configBeforeFix.repos.map((r) => r.name)).toEqual([
        "existing-svc",
      ]);

      await writeFile(path.join(homeDir, "AGENTS.md"), "# Fixed\n", "utf-8");

      const adopted = await runAdopt({ cwd: homeDir });
      expect(adopted.find((a) => a.name === "existing-svc")?.action).toBe(
        "skipped-conflict"
      );
      expect(adopted.find((a) => a.name === "fresh-svc")?.action).toBe(
        "adopted"
      );
      const configAfterFix = await loadConfig(homeDir);
      expect(configAfterFix.repos.map((r) => r.name)).toEqual([
        "existing-svc",
        "fresh-svc",
      ]);
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("adopt reports overlapping parent git checkout as skipped-conflict instead of omitting it", async () => {
    const sandbox = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-adopt-parent-conflict-")
    );

    try {
      const remotesDir = path.join(sandbox, "remotes");
      const homeDir = path.join(sandbox, "my-home");

      await mkdir(remotesDir, { recursive: true });
      await mkdir(homeDir, { recursive: true });

      await runInit({ claude: false, cwd: homeDir });
      await runAdd("https://example.com/child.git", {
        cwd: homeDir,
        name: "child",
        path: "team/child",
        sync: false,
      });

      const bareTeam = await createSeededBareRepo(remotesDir, "team");
      await cloneRepo(bareTeam, path.join(homeDir, "repos/team"));

      const preview = await runAdopt({ cwd: homeDir, dryRun: true });
      expect(preview).toHaveLength(1);
      expect(preview[0]?.name).toBe("team");
      expect(preview[0]?.action).toBe("skipped-conflict");
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("import traverses children of a git root and marks duplicate batch origins as skipped-duplicate", async () => {
    const sandbox = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-import-regressions-")
    );

    const homeDir = path.join(sandbox, "my-home");

    try {
      const remotesDir = path.join(sandbox, "remotes");
      const collectionDir = path.join(sandbox, "collection");
      const dupRoot = path.join(sandbox, "dups");

      await mkdir(remotesDir, { recursive: true });
      await mkdir(collectionDir, { recursive: true });
      await mkdir(dupRoot, { recursive: true });
      await mkdir(homeDir, { recursive: true });

      await runInit({ claude: false, cwd: homeDir });

      await runGit(["init"], collectionDir);
      const bareApi = await createSeededBareRepo(remotesDir, "api");
      await cloneRepo(bareApi, path.join(collectionDir, "api"));

      const rootScan = await runImport({
        clone: false,
        cwd: homeDir,
        from: collectionDir,
        maxDepth: 4,
      });

      expect(rootScan.items.find((i) => i.name === "collection")?.status).toBe(
        "skipped-no-origin"
      );
      expect(rootScan.items.find((i) => i.name === "api")?.status).toBe(
        "candidate"
      );

      const dupA = path.join(dupRoot, "copy-a");
      const dupB = path.join(dupRoot, "copy-b");
      await mkdir(dupA, { recursive: true });
      await mkdir(dupB, { recursive: true });
      await runGit(["init"], dupA);
      await runGit(["init"], dupB);

      const missingOrigin = path.join(remotesDir, "missing.git");
      await runGit(["remote", "add", "origin", missingOrigin], dupA);
      await runGit(["remote", "add", "origin", missingOrigin], dupB);

      const dupReport = await runImport({
        apply: true,
        clone: true,
        cwd: homeDir,
        from: dupRoot,
        maxDepth: 4,
      });

      expect(dupReport.hasErrors).toBe(true);
      expect(dupReport.items.map((i) => i.status)).toEqual([
        "failed",
        "skipped-duplicate",
      ]);

      const cfgAfterDup = await loadConfig(homeDir);
      expect(cfgAfterDup.repos).toHaveLength(0);
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "import --apply checks manifest writability before cloning",
    async () => {
      const sandbox = await mkdtemp(
        path.join(os.tmpdir(), "home-repo-import-ro-")
      );

      const homeDir = path.join(sandbox, "my-home");
      const manifestPath = path.join(homeDir, "home-repo.yaml");

      try {
        const remotesDir = path.join(sandbox, "remotes");
        const collectionDir = path.join(sandbox, "collection");

        await mkdir(remotesDir, { recursive: true });
        await mkdir(collectionDir, { recursive: true });
        await mkdir(homeDir, { recursive: true });

        await runInit({ claude: false, cwd: homeDir });
        const bareApi = await createSeededBareRepo(remotesDir, "api");
        await cloneRepo(bareApi, path.join(collectionDir, "api"));

        await chmod(manifestPath, 0o444);

        const roErr = await captureError(
          async () =>
            await runImport({
              apply: true,
              clone: true,
              cwd: homeDir,
              from: collectionDir,
              maxDepth: 4,
            })
        );

        expect(roErr).not.toBeNull();
        expect(await isGitRepo(path.join(homeDir, "repos/api"))).toBe(false);
      } finally {
        await chmod(manifestPath, 0o644).catch(() => null);
        await rm(sandbox, { force: true, recursive: true });
      }
    }
  );

  test("adopted checkout with relative origin stays compatible across sync, preflight, doctor, and remove --delete-files", async () => {
    const sandbox = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-adopt-rel-origin-")
    );

    try {
      const homeDir = path.join(sandbox, "home");
      await mkdir(homeDir, { recursive: true });

      const bareUpstream = await createSeededBareRepo(sandbox, "upstream");
      await runInit({ claude: false, cwd: homeDir });

      const adoptedDir = path.join(homeDir, "repos/adopted");
      await cloneRepo(bareUpstream, adoptedDir);
      await runGit(
        ["remote", "set-url", "origin", "../../../upstream.git"],
        adoptedDir
      );

      const adopted = await runAdopt({ cwd: homeDir });
      expect(adopted[0]?.action).toBe("adopted");

      const syncSummary = await runSync({ cwd: homeDir });
      expect(syncSummary.hasErrors).toBe(false);
      expect(syncSummary.repos[0]?.action).toBe("fetched");

      const preflight = await collectPreflightReport({
        cwd: homeDir,
        fetch: true,
      });

      expect(preflight.ok).toBe(true);

      const doctor = await collectDoctorReport({ cwd: homeDir });
      expect(doctor.hasErrors).toBe(false);
      expect(
        doctor.checks.find((c) => c.name === "repo-origins")?.severity
      ).toBe("ok");

      await runRemove("adopted", { cwd: homeDir, deleteFiles: true });
      expect(await isGitRepo(adoptedDir)).toBe(false);
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("import deduplicates sibling checkout against relative manifest URL", async () => {
    const sandbox = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-import-rel-dedup-")
    );

    try {
      const homeDir = path.join(sandbox, "home");
      const siblingDir = path.join(sandbox, "sibling");
      await mkdir(homeDir, { recursive: true });

      const bareShared = await createSeededBareRepo(sandbox, "shared");
      await rm(path.join(sandbox, "shared-seed"), {
        force: true,
        recursive: true,
      });
      await runInit({ claude: false, cwd: homeDir });
      await writeFile(
        path.join(homeDir, "home-repo.yaml"),
        "claude: false\nrepos:\n  alias: ../shared.git\n",
        "utf-8"
      );

      await cloneRepo(bareShared, siblingDir);
      await runGit(
        ["remote", "set-url", "origin", "../shared.git"],
        siblingDir
      );

      const report = await runImport({
        apply: true,
        clone: true,
        cwd: homeDir,
        from: sandbox,
        maxDepth: 2,
      });

      expect(report.hasErrors).toBe(false);
      expect(report.items).toHaveLength(1);
      expect(report.items[0]?.status).toBe("already-registered");
      const configAfter = await loadConfig(homeDir);
      expect(configAfter.repos.map((r) => r.name)).toEqual(["alias"]);
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("import --from resolves symlink + '..' through the filesystem for both scanning and reporting", async () => {
    const sandbox = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-import-symlink-from-")
    );

    try {
      const homeDir = path.join(sandbox, "home");
      const leftDir = path.join(sandbox, "left");
      const rightDir = path.join(sandbox, "right");
      const rightNested = path.join(rightDir, "nested");
      const leftSource = path.join(leftDir, "source");
      const rightSource = path.join(rightDir, "source");
      const remotesDir = path.join(sandbox, "remotes");

      await mkdir(homeDir, { recursive: true });
      await mkdir(rightNested, { recursive: true });
      await mkdir(leftSource, { recursive: true });
      await mkdir(rightSource, { recursive: true });
      await mkdir(remotesDir, { recursive: true });
      await symlink(rightNested, path.join(leftDir, "link"));

      const bareLeft = await createSeededBareRepo(remotesDir, "left-repo");
      const bareRight = await createSeededBareRepo(remotesDir, "right-repo");
      await cloneRepo(bareLeft, path.join(leftSource, "left-repo"));
      await cloneRepo(bareRight, path.join(rightSource, "right-repo"));

      await runInit({ claude: false, cwd: homeDir });

      const report = await runImport({
        apply: true,
        clone: false,
        cwd: homeDir,
        from: "../left/link/../source",
        maxDepth: 2,
      });

      expect(report.hasErrors).toBe(false);
      expect(report.items.map((i) => i.name)).toEqual(["right-repo"]);
      expect(report.items[0]?.sourcePath).toBe(
        await realpath(path.join(rightSource, "right-repo"))
      );
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("legacy relative manifest origin mismatch includes both resolved paths and repair hint", async () => {
    const sandbox = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-legacy-rel-origin-")
    );

    try {
      const homeDir = path.join(sandbox, "workspace/home");
      await mkdir(homeDir, { recursive: true });

      const bareUpstream = await createSeededBareRepo(sandbox, "upstream");
      await runInit({ claude: false, cwd: homeDir });

      const adoptedDir = path.join(homeDir, "repos/adopted");
      await cloneRepo(bareUpstream, adoptedDir);
      await runGit(
        ["remote", "set-url", "origin", "../../../../upstream.git"],
        adoptedDir
      );

      await writeFile(
        path.join(homeDir, "home-repo.yaml"),
        "claude: false\nrepos:\n  adopted: ../../../../upstream.git\n",
        "utf-8"
      );

      const syncSummary = await runSync({ cwd: homeDir, reposOnly: true });
      expect(syncSummary.hasErrors).toBe(true);
      expect(syncSummary.repos[0]?.action).toBe("failed");
      expect(syncSummary.repos[0]?.detail).toContain("resolved:");
      expect(syncSummary.repos[0]?.detail).toContain(
        "update the relative URL in home-repo.yaml"
      );
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("import does not treat an unresolved manifest path as already-registered for a real repository", async () => {
    const sandbox = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-import-unresolved-")
    );

    try {
      const homeDir = path.join(sandbox, "home");
      const scanDir = path.join(sandbox, "scan");
      await mkdir(homeDir, { recursive: true });
      await mkdir(scanDir, { recursive: true });

      const bareRemote = await createSeededBareRepo(homeDir, "remote");
      await rm(path.join(homeDir, "remote-seed"), {
        force: true,
        recursive: true,
      });

      await runInit({ claude: false, cwd: homeDir });
      await writeFile(
        path.join(homeDir, "home-repo.yaml"),
        "claude: false\nrepos:\n  future: ./missing/../remote.git\n",
        "utf-8"
      );

      await cloneRepo(bareRemote, path.join(scanDir, "remote"));
      const fileRemoteUrl = `file://${bareRemote}`;
      await runGit(
        ["remote", "set-url", "origin", fileRemoteUrl],
        path.join(scanDir, "remote")
      );

      const report = await runImport({
        apply: true,
        clone: true,
        cwd: homeDir,
        from: scanDir,
        maxDepth: 2,
      });

      expect(report.hasErrors).toBe(false);
      expect(report.items).toHaveLength(1);
      expect(report.items[0]?.status).toBe("imported");
      const configAfter = await loadConfig(homeDir);
      expect(configAfter.repos.map((r) => r.name)).toEqual([
        "future",
        "remote",
      ]);
      expect(configAfter.repos.find((r) => r.name === "remote")?.url).toBe(
        fileRemoteUrl
      );
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });
});
