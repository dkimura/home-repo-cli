import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { text } from "node:stream/consumers";

import { z } from "zod";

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
});

describe("CLI process execution", () => {
  const emptyResult = { exitCode: -1, stderr: "", stdout: "" };
  let tmpDir = "";

  const results = {
    beforeInit: emptyResult,
    doctorRes: emptyResult,
    docsDrift: emptyResult,
    docsOk: emptyResult,
    initRes: emptyResult,
    preflightRes: emptyResult,
    syncRes: emptyResult,
  };

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "home-repo-cli-"));

    results.beforeInit = await runCli(["status"], tmpDir);
    results.initRes = await runCli(["init"], tmpDir);
    results.docsOk = await runCli(["docs", "generate", "--check"], tmpDir);

    await writeFile(path.join(tmpDir, "AGENTS.md"), "# Drift\n", "utf-8");
    results.docsDrift = await runCli(["docs", "generate", "--check"], tmpDir);

    results.syncRes = await runCli(["sync", "--json"], tmpDir);
    results.preflightRes = await runCli(["preflight", "--json"], tmpDir);
    results.doctorRes = await runCli(["doctor", "--json"], tmpDir);
  });

  afterAll(async () => {
    if (tmpDir) {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("returns expected exit codes for uninitialized dir, init, docs --check, and doctor", () => {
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
  });
});
