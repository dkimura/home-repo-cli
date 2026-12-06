import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { text } from "node:stream/consumers";

import { z } from "zod";

import { loadConfig } from "../core/config.ts";
import { syncSkills } from "../core/skills.ts";
import { runAdd } from "./add.ts";
import { collectDoctorReport } from "./doctor.ts";
import { runInit } from "./init.ts";

const CLI_ENTRY = path.resolve(import.meta.dir, "../index.ts");

const exitCodeSchema = z.number().int();

const runCli = async (args: string[], cwd: string) => {
  const child = spawn(process.execPath, ["run", CLI_ENTRY, ...args], {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const [stdout, stderr, exitTuple] = await Promise.all([
    text(child.stdout),
    text(child.stderr),
    once(child, "close"),
  ]);

  const parsedCode = exitCodeSchema.safeParse(exitTuple[0]);
  const exitCode = parsedCode.success ? parsedCode.data : 1;

  return { exitCode, stderr, stdout };
};

describe("doctor command", () => {
  test("reports healthy home repo and detects unregistered repos, broken symlinks, and invalid skills", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "home-repo-doctor-"));

    try {
      await runInit({ claude: true, cwd: tmpDir });

      const healthy = await collectDoctorReport({ cwd: tmpDir });
      expect(healthy.hasErrors).toBe(false);
      expect(healthy.checks.every((c) => c.severity === "ok")).toBe(true);

      await mkdir(path.join(tmpDir, "repos/stray-repo"), { recursive: true });
      await mkdir(path.join(tmpDir, ".claude/skills"), { recursive: true });
      await symlink(
        "../../skills/does-not-exist",
        path.join(tmpDir, ".claude/skills/broken-link")
      );
      await mkdir(path.join(tmpDir, "skills/bad-skill"), { recursive: true });

      const unhealthy = await collectDoctorReport({ cwd: tmpDir });
      expect(unhealthy.hasErrors).toBe(true);
      expect(
        unhealthy.checks.find((c) => c.name === "repos-dir")?.severity
      ).toBe("warn");
      expect(
        unhealthy.checks.find((c) => c.name === "skill-links")?.severity
      ).toBe("warn");
      expect(unhealthy.checks.find((c) => c.name === "skills")?.severity).toBe(
        "error"
      );
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("warns on configured repositories that are not cloned yet", async () => {
    const tmpDir = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-doctor-missing-")
    );

    try {
      await runInit({ claude: true, cwd: tmpDir });
      await runAdd("https://example.com/uncloned.git", {
        cwd: tmpDir,
        sync: false,
      });

      const report = await collectDoctorReport({ cwd: tmpDir });
      expect(report.hasErrors).toBe(false);
      expect(
        report.checks.find((c) => c.name === "repos-cloned")?.severity
      ).toBe("warn");
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("detects wrong CLAUDE.md symlink target, copy-mode unsynced skills, updated gitignore hint, and skills FS errors", async () => {
    const tmpDir = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-doctor-extra-")
    );

    try {
      await runInit({ claude: true, cwd: tmpDir });

      await writeFile(
        path.join(tmpDir, "home-repo.yaml"),
        `claude: symlink
skills:
  mode: copy
  targets:
    - .claude/skills
repos: {}
`,
        "utf-8"
      );

      await writeFile(path.join(tmpDir, "README.md"), "# Readme\n", "utf-8");
      await rm(path.join(tmpDir, "CLAUDE.md"), { force: true });
      await symlink("README.md", path.join(tmpDir, "CLAUDE.md"));
      await writeFile(path.join(tmpDir, ".gitignore"), "custom\n", "utf-8");

      const skillDir = path.join(tmpDir, "skills/copy-skill");
      await mkdir(skillDir, { recursive: true });
      await writeFile(
        path.join(skillDir, "SKILL.md"),
        "---\nname: copy-skill\ndescription: Copy skill\n---\n# v1\n",
        "utf-8"
      );

      const beforeSync = await collectDoctorReport({ cwd: tmpDir });

      const claudeCheck = beforeSync.checks.find(
        (c) => c.name === "claude-link"
      );

      expect(claudeCheck?.severity).toBe("warn");
      expect(claudeCheck?.message).toContain('instead of "AGENTS.md"');

      const gitignoreCheck = beforeSync.checks.find(
        (c) => c.name === "gitignore"
      );

      expect(gitignoreCheck?.severity).toBe("warn");
      expect(gitignoreCheck?.message).toContain("home-repo sync --docs-only");

      const skillLinksBefore = beforeSync.checks.find(
        (c) => c.name === "skill-links"
      );

      expect(skillLinksBefore?.severity).toBe("warn");
      expect(skillLinksBefore?.message).toContain("copy-skill");
      expect(skillLinksBefore?.message).toContain("missing");

      const cfg = await loadConfig(tmpDir);
      await syncSkills(tmpDir, cfg);

      const afterSync = await collectDoctorReport({ cwd: tmpDir });
      expect(
        afterSync.checks.find((c) => c.name === "skill-links")?.severity
      ).toBe("ok");

      await rm(path.join(tmpDir, ".claude/skills"), {
        force: true,
        recursive: true,
      });
      await writeFile(
        path.join(tmpDir, ".claude/skills"),
        "not a directory\n",
        "utf-8"
      );

      const brokenTarget = await collectDoctorReport({ cwd: tmpDir });
      expect(brokenTarget.hasErrors).toBe(true);
      expect(
        brokenTarget.checks.find((c) => c.name === "skill-links")?.severity
      ).toBe("error");

      await rm(skillDir, { force: true, recursive: true });
      const brokenWithEmptySkills = await collectDoctorReport({ cwd: tmpDir });
      expect(brokenWithEmptySkills.hasErrors).toBe(true);
      expect(
        brokenWithEmptySkills.checks.find((c) => c.name === "skill-links")
          ?.severity
      ).toBe("error");
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });
});

describe("CLI process execution", () => {
  const emptyResult = { exitCode: -1, stderr: "", stdout: "" };
  let tmpDir = "";
  let altDir = "";

  const results = {
    beforeInit: emptyResult,
    cwdDocsRes: emptyResult,
    cwdInitRes: emptyResult,
    cwdMissingRemoveRes: emptyResult,
    cwdSchemaRes: emptyResult,
    cwdStatusRes: emptyResult,
    doctorRes: emptyResult,
    docsDrift: emptyResult,
    docsOk: emptyResult,
    initRes: emptyResult,
    invalidConcurrencyFloat: emptyResult,
    invalidConcurrencyHigh: emptyResult,
    invalidConcurrencyZero: emptyResult,
    invalidMaxDepth: emptyResult,
    preflightRes: emptyResult,
    syncRes: emptyResult,
  };

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "home-repo-cli-"));
    altDir = await mkdtemp(path.join(os.tmpdir(), "home-repo-cli-cwd-"));

    results.beforeInit = await runCli(["status"], tmpDir);
    results.initRes = await runCli(["init"], tmpDir);
    results.docsOk = await runCli(["docs", "generate", "--check"], tmpDir);

    await writeFile(path.join(tmpDir, "AGENTS.md"), "# Drift\n", "utf-8");
    results.docsDrift = await runCli(["docs", "generate", "--check"], tmpDir);

    results.syncRes = await runCli(["sync", "--json"], tmpDir);
    results.preflightRes = await runCli(["preflight", "--json"], tmpDir);
    results.doctorRes = await runCli(["doctor", "--json"], tmpDir);

    results.cwdInitRes = await runCli(["-C", altDir, "init"], tmpDir);
    results.cwdStatusRes = await runCli(
      ["-C", altDir, "status", "--json"],
      tmpDir
    );
    results.cwdDocsRes = await runCli(
      ["-C", altDir, "docs", "generate", "--check"],
      tmpDir
    );
    results.cwdSchemaRes = await runCli(
      ["-C", altDir, "schema", "--out", "my-schema.json"],
      tmpDir
    );
    await runAdd("https://example.com/nested.git", {
      cwd: altDir,
      name: "nested",
      sync: false,
    });
    results.cwdMissingRemoveRes = await runCli(
      ["-C", path.join(altDir, "typo-missing"), "remove", "nested"],
      tmpDir
    );

    results.invalidConcurrencyZero = await runCli(
      ["sync", "--concurrency", "0"],
      tmpDir
    );
    results.invalidConcurrencyHigh = await runCli(
      ["sync", "--concurrency", "99"],
      tmpDir
    );
    results.invalidConcurrencyFloat = await runCli(
      ["sync", "--concurrency", "1.5"],
      tmpDir
    );
    results.invalidMaxDepth = await runCli(
      ["import", "--from", ".", "--max-depth", "Infinity"],
      tmpDir
    );
  });

  afterAll(async () => {
    if (tmpDir) {
      await rm(tmpDir, { force: true, recursive: true });
    }

    if (altDir) {
      await rm(altDir, { force: true, recursive: true });
    }
  });

  test("returns expected exit codes for uninitialized dir, init, docs --check, doctor, global -C, and numeric CLI options", () => {
    expect(results.beforeInit.exitCode).toBe(1);
    expect(results.beforeInit.stderr).toContain("home-repo.yaml");

    expect(results.initRes.exitCode).toBe(0);
    expect(results.initRes.stdout).toContain("Initialized Home Repo");

    expect(results.docsOk.exitCode).toBe(0);

    expect(results.docsDrift.exitCode).toBe(1);

    expect(results.syncRes.exitCode).toBe(0);
    expect(JSON.parse(results.syncRes.stdout)).toMatchObject({
      hasErrors: false,
    });

    expect(results.preflightRes.exitCode).toBe(0);
    expect(JSON.parse(results.preflightRes.stdout)).toMatchObject({ ok: true });

    expect(results.doctorRes.exitCode).toBe(0);
    expect(JSON.parse(results.doctorRes.stdout)).toMatchObject({
      hasErrors: false,
    });

    expect(results.cwdInitRes.exitCode).toBe(0);
    expect(results.cwdStatusRes.exitCode).toBe(0);
    expect(JSON.parse(results.cwdStatusRes.stdout)).toMatchObject({
      repos: [],
    });
    expect(results.cwdDocsRes.exitCode).toBe(0);
    expect(results.cwdSchemaRes.exitCode).toBe(0);
    expect(results.cwdSchemaRes.stdout).toContain(
      path.join(altDir, "my-schema.json")
    );
    expect(results.cwdMissingRemoveRes.exitCode).toBe(1);
    expect(results.cwdMissingRemoveRes.stderr).toContain(
      "Working directory does not exist"
    );

    expect(results.invalidConcurrencyZero.exitCode).not.toBe(0);
    expect(results.invalidConcurrencyZero.stderr).toContain("between 1 and 32");
    expect(results.invalidConcurrencyHigh.exitCode).not.toBe(0);
    expect(results.invalidConcurrencyHigh.stderr).toContain("between 1 and 32");
    expect(results.invalidConcurrencyFloat.exitCode).not.toBe(0);
    expect(results.invalidConcurrencyFloat.stderr).toContain(
      "between 1 and 32"
    );
    expect(results.invalidMaxDepth.exitCode).not.toBe(0);
    expect(results.invalidMaxDepth.stderr).toContain("positive integer");
  });
});
