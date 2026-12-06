import type { Command } from "commander";

import {
  getRepoRelativePath,
  resolveDefaultConcurrency,
} from "../core/config.ts";
import { planDocsChanges } from "../core/docs.ts";
import type { RepoGitStatus } from "../core/git.ts";
import { getRepoStatus } from "../core/git.ts";
import { mapWithConcurrency } from "../utils/concurrency.ts";
import { resolveSafePath } from "../utils/paths.ts";
import {
  collectRepeatableOption,
  filterReposByArea,
  loadHomeRepoContext,
  resolveCommandCwd,
} from "./shared.ts";

export interface StatusOptions {
  json?: boolean;
  area?: string[];
  dirtyOnly?: boolean;
  cwd?: string;
}

export interface RepoStatusRow {
  name: string;
  area: string;
  path: string;
  url: string;
  git: RepoGitStatus;
}

export interface StatusReport {
  rootDir: string;
  repos: RepoStatusRow[];
  docsOutOfDate: string[];
}

const formatTable = (headers: string[], rows: string[][]) => {
  const widths = headers.map((header, idx) =>
    Math.max(header.length, ...rows.map((row) => (row[idx] ?? "").length))
  );

  const renderRow = (cols: string[]) =>
    cols.map((col, idx) => col.padEnd(widths[idx] ?? 0)).join("  ");

  return [
    renderRow(headers),
    widths.map((w) => "-".repeat(w)).join("  "),
    ...rows.map(renderRow),
  ].join("\n");
};

const formatRepoState = (git: RepoGitStatus) => {
  if (!git.exists) {
    return "missing";
  }

  if (git.error !== undefined && git.error !== "") {
    return "error";
  }

  return git.dirty ? "dirty" : "clean";
};

const formatBranch = (git: RepoGitStatus) => {
  if (!git.exists || (git.error !== undefined && git.error !== "")) {
    return "-";
  }

  return git.branch ?? "(detached)";
};

const formatSyncState = (git: RepoGitStatus) => {
  if (!git.exists) {
    return "-";
  }

  if (git.error !== undefined && git.error !== "") {
    return "error";
  }

  if (git.upstream === undefined || git.upstream === "") {
    return "no-upstream";
  }

  if (git.upstreamGone === true) {
    return "gone";
  }

  if (git.ahead === 0 && git.behind === 0) {
    return "up-to-date";
  }

  const parts: string[] = [];

  if (git.ahead > 0) {
    parts.push(`+${git.ahead}`);
  }

  if (git.behind > 0) {
    parts.push(`-${git.behind}`);
  }

  return parts.join("/");
};

export const collectStatus = async (options: StatusOptions) => {
  const { config, rootDir } = await loadHomeRepoContext(options.cwd);
  const filteredRepos = filterReposByArea(config, options.area);

  let rows = await mapWithConcurrency(
    filteredRepos,
    resolveDefaultConcurrency(),
    async (repo) => {
      const relPath = getRepoRelativePath(config, repo);
      const absPath = resolveSafePath(rootDir, relPath);
      const git = await getRepoStatus(absPath);

      return {
        git,
        area: repo.area ?? "-",
        name: repo.name,
        path: relPath,
        url: repo.url,
      } satisfies RepoStatusRow;
    }
  );

  if (options.dirtyOnly === true) {
    rows = rows.filter((row) => row.git.dirty);
  }

  const docChanges = await planDocsChanges(rootDir, config);
  const docsOutOfDate: string[] = [];

  for (const change of docChanges) {
    if (change.action !== "unchanged") {
      docsOutOfDate.push(`${change.relativePath} (${change.action})`);
    }
  }

  return {
    docsOutOfDate,
    rootDir,
    repos: rows,
  } satisfies StatusReport;
};

export const runStatus = async (options: StatusOptions) => {
  const report = await collectStatus(options);

  if (options.json === true) {
    console.log(JSON.stringify(report, null, 2));

    return;
  }

  if (report.repos.length === 0) {
    console.log("No matching repositories.");
  } else {
    const table = formatTable(
      ["REPO", "AREA", "PATH", "BRANCH", "STATE", "SYNC"],
      report.repos.map((row) => [
        row.name,
        row.area,
        row.path,
        formatBranch(row.git),
        formatRepoState(row.git),
        formatSyncState(row.git),
      ])
    );

    console.log(table);

    const erroredRows = report.repos.filter(
      (row) => row.git.error !== undefined && row.git.error !== ""
    );

    if (erroredRows.length > 0) {
      console.log("");
      console.log("Errors:");

      for (const row of erroredRows) {
        console.log(`  - ${row.name}: ${row.git.error}`);
      }
    }
  }

  console.log("");

  if (report.docsOutOfDate.length === 0) {
    console.log("Docs: up to date");
  } else {
    console.log(`Docs: out of date (${report.docsOutOfDate.join(", ")})`);
  }
};

export const registerStatusCommand = (program: Command) => {
  program
    .command("status")
    .description("Show status of all child repositories and generated docs")
    .option("--json", "Output status as JSON")
    .option(
      "-a, --area <area>",
      "Filter repositories by area (repeatable)",
      collectRepeatableOption,
      []
    )
    .option("--dirty-only", "Show only repositories with uncommitted changes")
    .action(async (opts: StatusOptions, command: Command) => {
      await runStatus({ ...opts, cwd: await resolveCommandCwd(command) });
    });
};
