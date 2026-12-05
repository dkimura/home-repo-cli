import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, constants, mkdir } from "node:fs/promises";
import path from "node:path";
import { text } from "node:stream/consumers";

export interface GitCommandResult {
  stdout: string;
  stderr: string;
}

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

export const runGit = async (args: string[], cwd?: string) => {
  const gitBin = await resolveGitExecutable();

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
    stdio: ["ignore", "pipe", "pipe"],
  });

  const [stdout, stderr, exitTuple] = await Promise.all([
    text(child.stdout),
    text(child.stderr),
    once(child, "close"),
  ]);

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
  await runGit(["fetch", "--prune"], repoDir);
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
  head?: string;
  dirty: boolean;
  ahead: number;
  behind: number;
  error?: string;
}

export const getRepoStatus = async (repoDir: string) => {
  if (!(await isGitRepo(repoDir))) {
    return {
      ahead: 0,
      behind: 0,
      dirty: false,
      exists: false,
    } satisfies RepoGitStatus;
  }

  try {
    const { stdout } = await runGit(
      ["status", "--porcelain=v2", "--branch"],
      repoDir
    );

    let branch: string | undefined;
    let upstream: string | undefined;
    let head: string | undefined;
    let ahead = 0;
    let behind = 0;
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
        }
      } else if (!line.startsWith("# ")) {
        dirty = true;
      }
    }

    return {
      ahead,
      behind,
      branch,
      dirty,
      head,
      upstream,
      exists: true,
    } satisfies RepoGitStatus;
  } catch (error) {
    return {
      ahead: 0,
      behind: 0,
      dirty: false,
      error: error instanceof Error ? error.message : String(error),
      exists: true,
    } satisfies RepoGitStatus;
  }
};

export type PullResult =
  | { status: "pulled" }
  | { status: "skipped-dirty" }
  | { status: "skipped-no-upstream" }
  | { status: "skipped-diverged"; message: string };

export const pullFastForward = async (repoDir: string) => {
  const status = await getRepoStatus(repoDir);

  if (status.dirty) {
    return { status: "skipped-dirty" } satisfies PullResult;
  }

  if (status.upstream === undefined || status.upstream === "") {
    return { status: "skipped-no-upstream" } satisfies PullResult;
  }

  try {
    await runGit(["pull", "--ff-only"], repoDir);

    return { status: "pulled" } satisfies PullResult;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    return { message, status: "skipped-diverged" } satisfies PullResult;
  }
};
