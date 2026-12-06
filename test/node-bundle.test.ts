import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  access,
  constants,
  mkdir,
  mkdtemp,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { text } from "node:stream/consumers";

import { z } from "zod/v4";

import { createSeededBareRepo } from "./helpers/git.fixture.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const ENTRYPOINT = path.join(REPO_ROOT, "src/index.ts");

const DEFAULT_NODE_SEARCH_DIRS = [
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
];

interface CliRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

interface NodeBundleWorkflowResults {
  init: CliRunResult;
  add: CliRunResult;
  sync: CliRunResult;
  status: CliRunResult;
  skillsImport: CliRunResult;
  skillsValidate: CliRunResult;
  skillsSync: CliRunResult;
  preflight: CliRunResult;
  doctor: CliRunResult;
  remove: CliRunResult;
}

const syncJsonSchema = z.object({
  hasErrors: z.boolean(),
  repos: z.array(z.object({ action: z.string(), name: z.string() })),
});

const statusJsonSchema = z.object({
  docsOutOfDate: z.array(z.string()),
  repos: z.array(
    z.object({
      git: z.object({ dirty: z.boolean(), exists: z.boolean() }),
      name: z.string(),
    })
  ),
});

const skillsImportJsonSchema = z.object({
  applied: z.boolean(),
  hasErrors: z.boolean(),
  items: z.array(z.object({ dirName: z.string(), status: z.string() })),
});

const skillsValidateJsonSchema = z.object({
  count: z.number(),
  issues: z.array(z.unknown()),
  ok: z.boolean(),
});

const skillsSyncJsonSchema = z.object({
  actions: z.array(z.object({ action: z.string(), skill: z.string() })),
});

const preflightJsonSchema = z.object({
  checks: z.array(z.object({ severity: z.string(), target: z.string() })),
  ok: z.boolean(),
});

const doctorJsonSchema = z.object({
  checks: z.array(z.object({ name: z.string(), severity: z.string() })),
  hasErrors: z.boolean(),
});

const resolveNodeExecutable = async () => {
  const envPath = process.env.PATH ?? "";
  const pathDirs = envPath.split(path.delimiter).filter(Boolean);
  const searchDirs = [...new Set([...pathDirs, ...DEFAULT_NODE_SEARCH_DIRS])];
  const binName = process.platform === "win32" ? "node.exe" : "node";

  const checks = await Promise.all(
    searchDirs.map(async (dir) => {
      const candidate = path.resolve(dir, binName);

      try {
        await access(candidate, constants.X_OK);
        const info = await stat(candidate);

        return info.isFile() ? candidate : null;
      } catch {
        return null;
      }
    })
  );

  const found = checks.find((p): p is string => p !== null);

  if (found === undefined) {
    throw new Error("node executable not found");
  }

  return found;
};

const runNodeBundle = async (
  nodeBin: string,
  bundlePath: string,
  args: readonly string[],
  cwd: string
) => {
  const child = spawn(nodeBin, [bundlePath, ...args], {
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
  } satisfies CliRunResult;
};

const collectStepOutcomes = (res: NodeBundleWorkflowResults) => {
  const entries: readonly (readonly [string, CliRunResult])[] = [
    ["init", res.init],
    ["add", res.add],
    ["sync", res.sync],
    ["status", res.status],
    ["skillsImport", res.skillsImport],
    ["skillsValidate", res.skillsValidate],
    ["skillsSync", res.skillsSync],
    ["preflight", res.preflight],
    ["doctor", res.doctor],
    ["remove", res.remove],
  ];

  return entries.map(([step, result]) => ({
    step,
    exitCode: result.exitCode,
    stderr: result.stderr,
  }));
};

describe("bundled CLI on Node.js", () => {
  let sandbox = "";
  let buildOk = false;
  let results: NodeBundleWorkflowResults | undefined;

  beforeAll(async () => {
    sandbox = await mkdtemp(path.join(os.tmpdir(), "home-repo-node-e2e-"));
    const packageDir = path.join(sandbox, "pkg");
    const buildDir = path.join(packageDir, "dist");
    const remotesDir = path.join(sandbox, "remotes");
    const homeDir = path.join(sandbox, "home-repo");

    await Promise.all([
      mkdir(buildDir, { recursive: true }),
      mkdir(remotesDir, { recursive: true }),
      mkdir(homeDir, { recursive: true }),
    ]);

    await writeFile(
      path.join(packageDir, "package.json"),
      '{"type":"module"}\n',
      "utf-8"
    );

    const buildResult = await Bun.build({
      entrypoints: [ENTRYPOINT],
      format: "esm",
      outdir: buildDir,
      target: "node",
    });

    buildOk = buildResult.success;
    const bundlePath = path.join(buildDir, "index.js");
    const nodeBin = await resolveNodeExecutable();

    const appBare = await createSeededBareRepo(remotesDir, "billing-api", {
      "skills/invoice-check/SKILL.md":
        "---\nname: invoice-check\ndescription: Check billing invoices\n---\n# Invoice Check\n",
    });

    const run = async (args: readonly string[]) =>
      await runNodeBundle(nodeBin, bundlePath, args, homeDir);

    results = {
      init: await run(["init"]),
      add: await run(["add", appBare, "--area", "billing"]),
      sync: await run(["sync", "--pull", "--json"]),
      status: await run(["status", "--json"]),
      skillsImport: await run(["skills", "import", "--apply", "--json"]),
      skillsValidate: await run(["skills", "validate", "--json"]),
      skillsSync: await run(["skills", "sync", "--json"]),
      preflight: await run(["preflight", "--json"]),
      doctor: await run(["doctor", "--json"]),
      remove: await run(["remove", "billing-api", "--delete-files"]),
    };
  });

  afterAll(async () => {
    if (sandbox !== "") {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("succeeds with zero exit code and valid sync/status JSON across all workflow steps", () => {
    expect(buildOk).toBe(true);

    if (results === undefined) {
      throw new Error("workflow results were not initialized");
    }

    const steps = collectStepOutcomes(results);

    expect(steps).toEqual(
      steps.map(({ step }) => ({ step, exitCode: 0, stderr: "" }))
    );

    const syncJson = syncJsonSchema.parse(JSON.parse(results.sync.stdout));

    expect(syncJson.hasErrors).toBe(false);
    expect(syncJson.repos[0]?.name).toBe("billing-api");
    expect(syncJson.repos[0]?.action).toBe("up-to-date");

    const statusJson = statusJsonSchema.parse(
      JSON.parse(results.status.stdout)
    );

    expect(statusJson.docsOutOfDate).toEqual([]);
    expect(statusJson.repos).toHaveLength(1);
    expect(statusJson.repos[0]?.name).toBe("billing-api");
    expect(statusJson.repos[0]?.git.exists).toBe(true);
    expect(statusJson.repos[0]?.git.dirty).toBe(false);
  });

  test("produces valid skills, preflight, and doctor JSON reports", () => {
    if (results === undefined) {
      throw new Error("workflow results were not initialized");
    }

    const skillsImportJson = skillsImportJsonSchema.parse(
      JSON.parse(results.skillsImport.stdout)
    );

    expect(skillsImportJson.applied).toBe(true);
    expect(skillsImportJson.hasErrors).toBe(false);
    expect(skillsImportJson.items[0]?.dirName).toBe("invoice-check");
    expect(skillsImportJson.items[0]?.status).toBe("imported");

    const skillsValidateJson = skillsValidateJsonSchema.parse(
      JSON.parse(results.skillsValidate.stdout)
    );

    expect(skillsValidateJson.ok).toBe(true);
    expect(skillsValidateJson.count).toBe(1);
    expect(skillsValidateJson.issues).toEqual([]);

    const skillsSyncJson = skillsSyncJsonSchema.parse(
      JSON.parse(results.skillsSync.stdout)
    );

    expect(
      skillsSyncJson.actions.some(
        (act) => act.skill === "invoice-check" && act.action === "linked"
      )
    ).toBe(true);

    const preflightJson = preflightJsonSchema.parse(
      JSON.parse(results.preflight.stdout)
    );

    expect(preflightJson.ok).toBe(true);

    const doctorJson = doctorJsonSchema.parse(
      JSON.parse(results.doctor.stdout)
    );

    expect(doctorJson.hasErrors).toBe(false);
  });
});
