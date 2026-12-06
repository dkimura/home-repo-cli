import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, constants, mkdir } from "node:fs/promises";
import path from "node:path";
import { text } from "node:stream/consumers";

import { stripTrailingChar } from "../utils/paths.ts";

export interface GitCommandResult {
  stdout: string;
  stderr: string;
}

export interface RunGitOptions {
  timeoutMs?: number;
}

const DEFAULT_GIT_TIMEOUT_MS = 120_000;
const SIGKILL_GRACE_MS = 2000;

const resolveGitTimeoutMs = (override?: number) => {
  if (override !== undefined && Number.isFinite(override) && override > 0) {
    return Math.trunc(override);
  }

  const envVal = process.env.HOME_REPO_GIT_TIMEOUT_MS;

  if (envVal !== undefined && envVal !== "") {
    const parsed = Math.trunc(Number(envVal));

    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }

  return DEFAULT_GIT_TIMEOUT_MS;
};

const DEFAULT_GIT_SEARCH_DIRS = [
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
];

let cachedGitPath: string | null = null;

const resolveGitExecutable = async () => {
  if (cachedGitPath !== null) {
    return cachedGitPath;
  }

  const envPath = process.env.PATH ?? "";
  const pathDirs = envPath.split(path.delimiter).filter(Boolean);
  const searchDirs = [...new Set([...pathDirs, ...DEFAULT_GIT_SEARCH_DIRS])];

  const checks = await Promise.all(
    searchDirs.map(async (dir) => {
      const candidate = path.join(dir, "git");

      try {
        await access(candidate, constants.X_OK);

        return candidate;
      } catch {
        return null;
      }
    })
  );

  const found = checks.find((p): p is string => p !== null);

  if (found === undefined) {
    throw new Error("git executable not found");
  }

  cachedGitPath = found;

  return found;
};

const killProcessTree = (
  child: ReturnType<typeof spawn>,
  signal: NodeJS.Signals
) => {
  if (child.pid !== undefined && process.platform !== "win32") {
    try {
      process.kill(-child.pid, signal);

      return;
    } catch {
      child.kill(signal);

      return;
    }
  }

  child.kill(signal);
};

const isProcessGroupAlive = (pid: number) => {
  try {
    process.kill(-pid, 0);

    return true;
  } catch {
    return false;
  }
};

const forceKillProcessGroupIfAlive = (child: ReturnType<typeof spawn>) => {
  if (
    child.pid !== undefined &&
    process.platform !== "win32" &&
    isProcessGroupAlive(child.pid)
  ) {
    killProcessTree(child, "SIGKILL");
  }
};

export const runGit = async (
  args: string[],
  cwd?: string,
  options?: RunGitOptions
) => {
  const gitBin = await resolveGitExecutable();
  const timeoutMs = resolveGitTimeoutMs(options?.timeoutMs);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
  };

  if (cwd !== undefined && cwd !== "") {
    env.GIT_CEILING_DIRECTORIES = path.dirname(path.resolve(cwd));
  }

  const child = spawn(gitBin, args, {
    cwd,
    env,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });

  let timedOut = false;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    killProcessTree(child, "SIGTERM");

    forceKillTimer = setTimeout(() => {
      killProcessTree(child, "SIGKILL");
    }, SIGKILL_GRACE_MS);

    forceKillTimer.unref();
  }, timeoutMs);

  timeoutTimer.unref();

  let stdout = "";
  let stderr = "";
  let exitTuple: unknown[];

  try {
    [stdout, stderr, exitTuple] = await Promise.all([
      text(child.stdout),
      text(child.stderr),
      once(child, "close"),
    ]);
  } finally {
    clearTimeout(timeoutTimer);

    if (forceKillTimer !== undefined) {
      clearTimeout(forceKillTimer);
    }
  }

  if (timedOut) {
    forceKillProcessGroupIfAlive(child);

    throw new Error(
      `Command timed out after ${timeoutMs}ms: git ${args.join(" ")}`
    );
  }

  const exitCode: unknown = exitTuple[0];

  if (exitCode !== 0) {
    throw new Error(
      `Command failed: git ${args.join(" ")}\n${stderr.trimEnd()}`
    );
  }

  return {
    stderr: stderr.trimEnd(),
    stdout: stdout.trimEnd(),
  } satisfies GitCommandResult;
};

export const isGitAvailable = async () => {
  try {
    await runGit(["--version"]);

    return true;
  } catch {
    return false;
  }
};

export const isGitRepo = async (dir: string) => {
  try {
    await access(path.join(dir, ".git"));

    return true;
  } catch {
    return false;
  }
};

export const cloneRepo = async (
  url: string,
  targetDir: string,
  branch?: string
) => {
  await mkdir(path.dirname(targetDir), { recursive: true });
  const args = ["clone"];

  if (branch !== undefined && branch !== "") {
    args.push("--branch", branch);
  }

  args.push("--", url, targetDir);
  await runGit(args);
};

export const fetchRepo = async (repoDir: string) => {
  await runGit(["fetch", "--prune", "origin"], repoDir);
};

export const getOriginUrl = async (repoDir: string) => {
  try {
    const { stdout } = await runGit(["remote", "get-url", "origin"], repoDir);
    const trimmed = stdout.trim();

    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
};

export interface LocalWorkCheck {
  hasUnpushedCommits: boolean;
  hasStash: boolean;
  error?: string;
}

const runRevListHeadSafe = async (repoDir: string) => {
  try {
    return await runGit(
      ["rev-list", "HEAD", "--not", "--remotes", "--max-count=1"],
      repoDir
    );
  } catch {
    return { stderr: "", stdout: "" };
  }
};

export const checkLocalOnlyWork = async (repoDir: string) => {
  if (!(await isGitRepo(repoDir))) {
    return {
      hasStash: false,
      hasUnpushedCommits: false,
    } satisfies LocalWorkCheck;
  }

  try {
    const [branchesLog, headLog, stashOut] = await Promise.all([
      runGit(
        ["log", "--branches", "--not", "--remotes", "--oneline", "-n", "1"],
        repoDir
      ),
      runRevListHeadSafe(repoDir),
      runGit(["stash", "list"], repoDir),
    ]);

    return {
      hasStash: stashOut.stdout.trim().length > 0,
      hasUnpushedCommits:
        branchesLog.stdout.trim().length > 0 ||
        headLog.stdout.trim().length > 0,
    } satisfies LocalWorkCheck;
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
      hasStash: false,
      hasUnpushedCommits: false,
    } satisfies LocalWorkCheck;
  }
};

export const hasUnpushedCommits = async (repoDir: string) => {
  const check = await checkLocalOnlyWork(repoDir);

  return check.hasUnpushedCommits || check.error !== undefined;
};

export interface RepoGitStatus {
  exists: boolean;
  branch?: string;
  upstream?: string;
  upstreamGone?: boolean;
  head?: string;
  dirty: boolean;
  ahead: number;
  behind: number;
  error?: string;
}

const parsePorcelainV2Status = (stdout: string) => {
  let branch: string | undefined;
  let upstream: string | undefined;
  let head: string | undefined;
  let ahead = 0;
  let behind = 0;
  let hasAheadBehind = false;
  let dirty = false;

  for (const line of stdout.split("\n")) {
    if (!line) {
      continue;
    }

    if (line.startsWith("# branch.oid ")) {
      const oid = line.slice("# branch.oid ".length).trim();

      if (oid && oid !== "(initial)") {
        head = oid.slice(0, 7);
      }
    } else if (line.startsWith("# branch.head ")) {
      branch = line.slice("# branch.head ".length).trim();
    } else if (line.startsWith("# branch.upstream ")) {
      upstream = line.slice("# branch.upstream ".length).trim();
    } else if (line.startsWith("# branch.ab ")) {
      const match = /\+(?<ahead>\d+)\s+-(?<behind>\d+)/u.exec(line);

      if (match?.groups) {
        ahead = Math.trunc(Number(match.groups.ahead ?? "0"));
        behind = Math.trunc(Number(match.groups.behind ?? "0"));
        hasAheadBehind = true;
      }
    } else if (!line.startsWith("# ")) {
      dirty = true;
    }
  }

  const upstreamGone =
    upstream !== undefined && upstream !== "" && !hasAheadBehind;

  const status: RepoGitStatus = {
    ahead,
    behind,
    branch,
    dirty,
    head,
    upstream,
    upstreamGone,
    exists: true,
  };

  return status;
};

export const getRepoStatus = async (repoDir: string) => {
  if (!(await isGitRepo(repoDir))) {
    const missing: RepoGitStatus = {
      ahead: 0,
      behind: 0,
      dirty: false,
      exists: false,
    };

    return missing;
  }

  try {
    const { stdout } = await runGit(
      ["status", "--porcelain=v2", "--branch"],
      repoDir
    );

    return parsePorcelainV2Status(stdout);
  } catch (error) {
    const failed: RepoGitStatus = {
      ahead: 0,
      behind: 0,
      dirty: false,
      error: error instanceof Error ? error.message : String(error),
      exists: true,
    };

    return failed;
  }
};

export interface IgnoredFilesCheck {
  files: string[];
  error?: string;
}

export const listIgnoredFiles = async (repoDir: string) => {
  if (!(await isGitRepo(repoDir))) {
    return { files: [] } satisfies IgnoredFilesCheck;
  }

  try {
    const { stdout } = await runGit(
      ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"],
      repoDir
    );

    const files: string[] = [];

    for (const entry of stdout.split("\0")) {
      const rel = stripTrailingChar(entry, "/");

      if (rel !== "") {
        files.push(rel);
      }
    }

    return { files } satisfies IgnoredFilesCheck;
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
      files: [],
    } satisfies IgnoredFilesCheck;
  }
};

export type PullResult =
  | { status: "pulled" }
  | { status: "up-to-date" }
  | { status: "skipped-dirty" }
  | { status: "skipped-no-upstream" }
  | { status: "skipped-upstream-gone" }
  | { status: "skipped-non-origin-upstream"; upstream: string }
  | { status: "skipped-diverged"; message: string }
  | { status: "failed"; message: string };

const NON_FF_ERROR_RE = /not possible to fast-forward|cannot fast-forward/iu;

export const pullFastForward = async (repoDir: string) => {
  const status = await getRepoStatus(repoDir);

  if (status.error !== undefined && status.error !== "") {
    return { message: status.error, status: "failed" } satisfies PullResult;
  }

  if (status.dirty) {
    return { status: "skipped-dirty" } satisfies PullResult;
  }

  if (status.upstream === undefined || status.upstream === "") {
    return { status: "skipped-no-upstream" } satisfies PullResult;
  }

  if (!status.upstream.startsWith("origin/")) {
    return {
      status: "skipped-non-origin-upstream",
      upstream: status.upstream,
    } satisfies PullResult;
  }

  if (status.upstreamGone === true) {
    return { status: "skipped-upstream-gone" } satisfies PullResult;
  }

  if (status.behind === 0) {
    return { status: "up-to-date" } satisfies PullResult;
  }

  if (status.ahead > 0) {
    return {
      message: "local branch has diverged from upstream",
      status: "skipped-diverged",
    } satisfies PullResult;
  }

  try {
    await runGit(["merge", "--ff-only", "@{u}"], repoDir);

    return { status: "pulled" } satisfies PullResult;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    if (NON_FF_ERROR_RE.test(message)) {
      return { message, status: "skipped-diverged" } satisfies PullResult;
    }

    return { message, status: "failed" } satisfies PullResult;
  }
};
