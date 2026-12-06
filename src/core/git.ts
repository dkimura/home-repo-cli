import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, constants, mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { text } from "node:stream/consumers";

import { z } from "zod/v4";

import { redactGitUrl, stripTrailingChar } from "../utils/paths.ts";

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

const INHERITED_GIT_REPO_ENV_KEYS = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_CONFIG",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "GIT_DIR",
  "GIT_GRAFT_FILE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_OBJECT_DIRECTORY",
  "GIT_PREFIX",
  "GIT_QUARANTINE_PATH",
  "GIT_REPLACE_REF_BASE",
  "GIT_SHALLOW_FILE",
  "GIT_SUPER_PREFIX",
  "GIT_WORK_TREE",
] as const;

const EMBEDDED_CREDENTIAL_URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s'"`]+/giu;

const sanitizeGitArgsForError = (args: readonly string[]) =>
  args.map((arg) => (arg.includes("://") ? redactGitUrl(arg) : arg)).join(" ");

const sanitizeGitStderr = (stderr: string) =>
  stderr
    .trimEnd()
    .replaceAll(EMBEDDED_CREDENTIAL_URL_RE, (match) => redactGitUrl(match));

const buildGitChildEnv = (cwd?: string) => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
  };

  for (const key of INHERITED_GIT_REPO_ENV_KEYS) {
    Reflect.deleteProperty(env, key);
  }

  if (cwd !== undefined && cwd !== "") {
    env.GIT_CEILING_DIRECTORIES = path.dirname(path.resolve(cwd));
  }

  return env;
};

let cachedGitPath: string | null = null;

const resolveGitExecutable = async () => {
  if (cachedGitPath !== null) {
    return cachedGitPath;
  }

  const envPath = process.env.PATH ?? "";
  const pathDirs = envPath.split(path.delimiter).filter(Boolean);
  const searchDirs = [...new Set([...pathDirs, ...DEFAULT_GIT_SEARCH_DIRS])];
  const binName = process.platform === "win32" ? "git.exe" : "git";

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

const stripRecordNewline = (output: string) => {
  if (process.platform === "win32" && output.endsWith("\r\n")) {
    return output.slice(0, -2);
  }

  return output.endsWith("\n") ? output.slice(0, -1) : output;
};

export const runGit = async (
  args: string[],
  cwd?: string,
  options?: RunGitOptions
) => {
  const gitBin = await resolveGitExecutable();
  const timeoutMs = resolveGitTimeoutMs(options?.timeoutMs);

  const env = buildGitChildEnv(cwd);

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
      `Command timed out after ${timeoutMs}ms: git ${sanitizeGitArgsForError(args)}`
    );
  }

  const [exitCode, exitSignal] = exitTuple;

  if (exitCode !== 0) {
    const parsedSignal = z.string().safeParse(exitSignal);

    const signalSuffix =
      exitCode === null && parsedSignal.success
        ? ` (signal ${parsedSignal.data})`
        : "";

    const safeStderr = sanitizeGitStderr(stderr);

    throw new Error(
      `Command failed${signalSuffix}: git ${sanitizeGitArgsForError(args)}\n${safeStderr}`
    );
  }

  return {
    stderr: stderr.trimEnd(),
    stdout: stripRecordNewline(stdout),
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
  await runGit(args, path.dirname(targetDir));
};

export const fetchRepo = async (repoDir: string) => {
  await runGit(["fetch", "--prune", "origin"], repoDir);
};

export const getOriginUrl = async (repoDir: string) => {
  try {
    const { stdout } = await runGit(["remote", "get-url", "origin"], repoDir);

    return stdout.length > 0 ? stdout : null;
  } catch {
    return null;
  }
};

export interface LocalWorkCheck {
  hasUnpushedCommits: boolean;
  hasStash: boolean;
  error?: string;
}

const UNBORN_HEAD_ERROR_RE = /bad revision 'HEAD'|ambiguous argument 'HEAD'/iu;

const runRevListHeadSafe = async (repoDir: string) => {
  try {
    return await runGit(
      ["rev-list", "HEAD", "--not", "--remotes", "--max-count=1"],
      repoDir
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    if (UNBORN_HEAD_ERROR_RE.test(message)) {
      return { stderr: "", stdout: "" };
    }

    throw error;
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

export interface UnpushedCommitsCheck {
  hasUnpushedCommits: boolean;
  error?: string;
}

export const checkUnpushedCommits = async (repoDir: string) => {
  if (!(await isGitRepo(repoDir))) {
    return {
      hasUnpushedCommits: false,
    } satisfies UnpushedCommitsCheck;
  }

  try {
    const [branchesLog, headLog] = await Promise.all([
      runGit(
        ["log", "--branches", "--not", "--remotes", "--oneline", "-n", "1"],
        repoDir
      ),
      runRevListHeadSafe(repoDir),
    ]);

    return {
      hasUnpushedCommits:
        branchesLog.stdout.trim().length > 0 ||
        headLog.stdout.trim().length > 0,
    } satisfies UnpushedCommitsCheck;
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
      hasUnpushedCommits: false,
    } satisfies UnpushedCommitsCheck;
  }
};

export const hasUnpushedCommits = async (repoDir: string) => {
  const check = await checkUnpushedCommits(repoDir);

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

  if (!status.exists) {
    return {
      message: "repository does not exist",
      status: "failed",
    } satisfies PullResult;
  }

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
