import { describe, expect, test } from "bun:test";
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

import { runAdd } from "../src/commands/add.ts";
import { runImport } from "../src/commands/adopt.ts";
import { runDocsGenerate } from "../src/commands/docs.ts";
import { runInit } from "../src/commands/init.ts";
import { collectPreflightReport } from "../src/commands/preflight.ts";
import { runRemove } from "../src/commands/remove.ts";
import { collectStatus } from "../src/commands/status.ts";
import { runSync } from "../src/commands/sync.ts";
import {
  generateConfigJsonSchema,
  homeRepoConfigSchema,
} from "../src/core/config.ts";
import { applyDocsChanges, planDocsChanges } from "../src/core/docs.ts";
import { cloneRepo, getRepoStatus, runGit } from "../src/core/git.ts";
import { syncGitignore } from "../src/core/gitignore.ts";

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

const captureError = async <T>(fn: () => Promise<T>) => {
  try {
    await fn();

    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

describe("QA regression tests (H1-H4, M1-M7)", () => {
  test("H1 & M6: CLAUDE.md symlink -> pointer does not corrupt AGENTS.md, and custom CLAUDE.md is protected", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "home-repo-h1-"));

    try {
      const symlinkConfig = homeRepoConfigSchema.parse({
        agentFiles: {
          claude: { enabled: true, mode: "symlink" },
          primary: "AGENTS.md",
        },
      });

      await applyDocsChanges(await planDocsChanges(tmpDir, symlinkConfig));

      const agentsBefore = await readFile(
        path.join(tmpDir, "AGENTS.md"),
        "utf-8"
      );

      const pointerConfig = homeRepoConfigSchema.parse({
        agentFiles: {
          claude: { enabled: true, mode: "pointer" },
          primary: "AGENTS.md",
        },
      });

      await applyDocsChanges(await planDocsChanges(tmpDir, pointerConfig));

      const claudeStat = await lstat(path.join(tmpDir, "CLAUDE.md"));
      expect(claudeStat.isSymbolicLink()).toBe(false);
      expect(await readFile(path.join(tmpDir, "CLAUDE.md"), "utf-8")).toBe(
        "@AGENTS.md\n"
      );
      expect(await readFile(path.join(tmpDir, "AGENTS.md"), "utf-8")).toBe(
        agentsBefore
      );

      await writeFile(
        path.join(tmpDir, "CLAUDE.md"),
        "@AGENTS.md\n\nCustom user instructions\n",
        "utf-8"
      );

      const m6Error = await captureError(
        async () => await planDocsChanges(tmpDir, symlinkConfig)
      );

      expect(m6Error).toContain("Refusing to replace custom CLAUDE.md");
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("H2: malformed markers in AGENTS.md and .gitignore error without deleting user content", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "home-repo-h2-"));

    try {
      const config = homeRepoConfigSchema.parse({});

      await writeFile(
        path.join(tmpDir, "AGENTS.md"),
        "# Home\n\n<!-- home-repo:other-repos:start -->\n## My Section\nImportant text\n",
        "utf-8"
      );

      const docsErr = await captureError(
        async () => await planDocsChanges(tmpDir, config)
      );

      expect(docsErr).toContain("Malformed agent doc markers");
      expect(await readFile(path.join(tmpDir, "AGENTS.md"), "utf-8")).toContain(
        "Important text"
      );

      await writeFile(
        path.join(tmpDir, ".gitignore"),
        "# home-repo:start\nrepos/\n*.secret\n",
        "utf-8"
      );

      const giErr = await captureError(
        async () => await syncGitignore(tmpDir, config)
      );

      expect(giErr).toContain("Malformed .gitignore markers");
      expect(
        await readFile(path.join(tmpDir, ".gitignore"), "utf-8")
      ).toContain("*.secret");
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("H3 & M5: remove --delete-files blocks non-git dir, corrupt .git, detached HEAD, and stash; GIT_CEILING_DIRECTORIES isolates parent repo", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "home-repo-h3-"));

    try {
      const remotesDir = path.join(sandbox, "remotes");
      const homeDir = path.join(sandbox, "my-home");

      await mkdir(remotesDir, { recursive: true });
      await mkdir(homeDir, { recursive: true });

      await runGit(["init"], homeDir);
      await runInit({ claude: false, cwd: homeDir });

      const bareDir = await createSeededBareRepo(remotesDir, "svc");
      await runAdd(bareDir, { cwd: homeDir, sync: true });

      const cloneDir = path.join(homeDir, "repos/svc");
      await runGit(["config", "user.email", "dev@example.com"], cloneDir);
      await runGit(["config", "user.name", "Dev"], cloneDir);

      await writeFile(path.join(cloneDir, "stash.txt"), "stashed\n", "utf-8");
      await runGit(["add", "stash.txt"], cloneDir);
      await runGit(["stash", "push", "-m", "wip"], cloneDir);

      const stashErr = await captureError(async () => {
        await runRemove("svc", { cwd: homeDir, deleteFiles: true });
      });

      expect(stashErr).toContain("stashed changes");

      await runGit(["stash", "drop"], cloneDir);
      await runGit(["checkout", "--detach", "HEAD"], cloneDir);
      await writeFile(path.join(cloneDir, "detached.txt"), "x\n", "utf-8");
      await runGit(["add", "detached.txt"], cloneDir);
      await runGit(["commit", "-m", "Detached commit"], cloneDir);

      const detachedErr = await captureError(async () => {
        await runRemove("svc", { cwd: homeDir, deleteFiles: true });
      });

      expect(detachedErr).toContain("unpushed local commits");

      await writeFile(path.join(cloneDir, ".git/HEAD"), "corrupted\n", "utf-8");
      const corruptStatus = await getRepoStatus(cloneDir);
      expect(corruptStatus.error).toBeDefined();

      const corruptErr = await captureError(async () => {
        await runRemove("svc", { cwd: homeDir, deleteFiles: true });
      });

      expect(corruptErr).toContain("corrupted");

      await rm(path.join(cloneDir, ".git"), { force: true, recursive: true });

      const nonGitErr = await captureError(async () => {
        await runRemove("svc", { cwd: homeDir, deleteFiles: true });
      });

      expect(nonGitErr).toContain("not a git repository");
      expect(await pathExists(cloneDir)).toBe(true);
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("H4 & M1: schema uses io:input (no required defaults) and add writes block-style YAML repos", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "home-repo-h4-m1-"));

    try {
      const schema = generateConfigJsonSchema();
      expect(schema.required ?? []).toHaveLength(0);
      expect(schema.additionalProperties).toBe(false);

      await runInit({ claude: false, cwd: tmpDir });
      await runAdd("https://example.com/alpha.git", {
        cwd: tmpDir,
        sync: false,
      });

      const yamlText = await readFile(
        path.join(tmpDir, "home-repo.yaml"),
        "utf-8"
      );

      expect(yamlText).toContain("repos:\n  - name: alpha");
      expect(yamlText).not.toContain("repos:\n  [");
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("M2, M3, M4: import excludes Home Repo itself, flags name-conflict, and handles partial clone failures", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "home-repo-m234-"));

    try {
      const remotesDir = path.join(sandbox, "remotes");
      const ghqDir = path.join(sandbox, "ghq");
      const homeDir = path.join(ghqDir, "my-home");

      await mkdir(remotesDir, { recursive: true });
      await mkdir(path.join(ghqDir, "org-a"), { recursive: true });
      await mkdir(path.join(ghqDir, "org-b"), { recursive: true });
      await mkdir(homeDir, { recursive: true });

      const homeBare = await createSeededBareRepo(remotesDir, "my-home");
      await runGit(["init"], homeDir);
      await runGit(["remote", "add", "origin", homeBare], homeDir);
      await runInit({ claude: false, cwd: homeDir });

      const bareA = await createSeededBareRepo(remotesDir, "utils");
      const bareBDir = path.join(remotesDir, "org-b");
      await mkdir(bareBDir, { recursive: true });
      const bareB = await createSeededBareRepo(bareBDir, "utils");

      await cloneRepo(bareA, path.join(ghqDir, "org-a/utils"));
      await cloneRepo(bareB, path.join(ghqDir, "org-b/utils"));

      const brokenDir = path.join(ghqDir, "org-a/broken");
      await mkdir(brokenDir, { recursive: true });
      await runGit(["init"], brokenDir);
      await runGit(
        ["remote", "add", "origin", path.join(remotesDir, "missing.git")],
        brokenDir
      );

      const symlinkedGhq = path.join(sandbox, "ghq-link");
      await symlink(ghqDir, symlinkedGhq);
      const realHomeDir = await realpath(homeDir);

      const results = await runImport({
        apply: true,
        clone: true,
        cwd: realHomeDir,
        from: symlinkedGhq,
        maxDepth: 4,
      });

      expect(results.some((r) => r.name === "my-home")).toBe(false);
      expect(results.some((r) => r.status === "name-conflict")).toBe(true);
      expect(results.find((r) => r.name === "missing")?.status).toBe("failed");
      expect(
        results.find((r) => r.name === "utils" && r.status === "imported")
      ).toBeDefined();
      expect(await runDocsGenerate({ check: true, cwd: homeDir })).toBe(true);

      process.exitCode = 0;
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("M7: unknown --area fails in preflight, sync, and status", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "home-repo-m7-"));

    try {
      await runInit({ claude: false, cwd: tmpDir });
      await runAdd("https://example.com/a.git", {
        area: "core",
        cwd: tmpDir,
        sync: false,
      });

      const preflightErr = await captureError(
        async () =>
          await collectPreflightReport({
            area: ["nope"],
            cwd: tmpDir,
            fetch: false,
          })
      );

      expect(preflightErr).toContain("Unknown area(s): nope");

      const syncErr = await captureError(
        async () => await runSync({ area: ["nope"], cwd: tmpDir })
      );

      expect(syncErr).toContain("Unknown area(s): nope");

      const statusErr = await captureError(
        async () => await collectStatus({ area: ["nope"], cwd: tmpDir })
      );

      expect(statusErr).toContain("Unknown area(s): nope");
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });
});
