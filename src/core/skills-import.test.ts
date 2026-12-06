import { describe, expect, test } from "bun:test";
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { parseConfig } from "./config.ts";
import { getSkillScanDirs, importSkillsFromRepos } from "./skills-import.ts";
import { MANAGED_COPY_MARKER } from "./skills.ts";

const pathExists = async (target: string) => {
  try {
    await access(target);

    return true;
  } catch {
    return false;
  }
};

const writeSkillFiles = async (
  baseDir: string,
  relSkillDir: string,
  files: Record<string, string>
) => {
  const skillDir = path.join(baseDir, relSkillDir);
  await mkdir(skillDir, { recursive: true });

  await Promise.all(
    Object.entries(files).map(async ([relFile, content]) => {
      const filePath = path.join(skillDir, relFile);
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, content, "utf-8");
    })
  );
};

const makeSkillMd = (name: string, description: string, body = "# Usage\n") =>
  `---\nname: ${name}\ndescription: ${description}\n---\n${body}`;

describe("skills import core", () => {
  test("scans default and custom directories, previews without writing, and copies cleanly on apply", async () => {
    const tmpDir = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-skills-import-")
    );

    try {
      const config = parseConfig({
        repos: {
          "repo-a": "https://example.com/repo-a.git",
          "repo-b": "https://example.com/repo-b.git",
          uncloned: "https://example.com/uncloned.git",
        },
        skills: {
          targets: [".claude/skills", ".codex/skills"],
        },
      });

      const repoADir = path.join(tmpDir, "repos/repo-a");
      const repoBDir = path.join(tmpDir, "repos/repo-b");

      await writeSkillFiles(repoADir, ".claude/skills/deploy", {
        "SKILL.md": makeSkillMd("deploy", "Deploy services"),
        "references/checklist.md": "- run tests\n",
      });

      await writeSkillFiles(repoADir, "skills/not-a-skill", {
        "README.md": "ignored because no SKILL.md\n",
      });

      await writeSkillFiles(repoBDir, ".agents/skills/lint-fix", {
        "SKILL.md": makeSkillMd("lint-fix", "Fix lint issues"),
        "scripts/run.sh": "#!/bin/sh\necho ok\n",
      });

      await symlink(
        "run.sh",
        path.join(repoBDir, ".agents/skills/lint-fix/scripts/alias.sh")
      );

      await writeSkillFiles(repoBDir, ".codex/skills/custom-tool", {
        "SKILL.md": makeSkillMd("custom-tool", "Custom harness skill"),
      });

      const preview = await importSkillsFromRepos(tmpDir, config);
      expect(preview.applied).toBe(false);
      expect(preview.hasErrors).toBe(false);
      expect(preview.scannedRepos).toEqual(["repo-a", "repo-b"]);
      expect(preview.skippedUnclonedRepos).toEqual(["uncloned"]);
      expect(preview.items).toHaveLength(3);
      expect(preview.items.map((item) => item.dirName)).toEqual([
        "custom-tool",
        "deploy",
        "lint-fix",
      ]);
      expect(preview.items.every((item) => item.status === "candidate")).toBe(
        true
      );
      expect(await pathExists(path.join(tmpDir, "skills/deploy"))).toBe(false);

      const applied = await importSkillsFromRepos(tmpDir, config, {
        apply: true,
      });

      expect(applied.applied).toBe(true);
      expect(applied.hasErrors).toBe(false);
      expect(applied.items.every((item) => item.status === "imported")).toBe(
        true
      );

      expect(
        await readFile(
          path.join(tmpDir, "skills/deploy/references/checklist.md"),
          "utf-8"
        )
      ).toBe("- run tests\n");

      const copiedLinkPath = path.join(
        tmpDir,
        "skills/lint-fix/scripts/alias.sh"
      );

      const copiedLinkStat = await lstat(copiedLinkPath);
      expect(copiedLinkStat.isSymbolicLink()).toBe(true);
      expect(await readlink(copiedLinkPath)).toBe("run.sh");

      expect(
        await pathExists(path.join(repoADir, ".claude/skills/deploy/SKILL.md"))
      ).toBe(true);
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("deduplicates same-repo symlink pointing to canonical skill directory", async () => {
    const tmpDir = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-skills-dedup-")
    );

    try {
      const config = parseConfig({
        repos: { web: "https://example.com/web.git" },
      });

      const webDir = path.join(tmpDir, "repos/web");

      await writeSkillFiles(webDir, "skills/ui-audit", {
        "SKILL.md": makeSkillMd("ui-audit", "Audit UI components"),
      });

      await mkdir(path.join(webDir, ".claude/skills"), { recursive: true });
      await symlink(
        "../../skills/ui-audit",
        path.join(webDir, ".claude/skills/ui-audit")
      );

      const report = await importSkillsFromRepos(tmpDir, config);
      expect(report.items).toHaveLength(1);
      expect(report.items[0]?.status).toBe("candidate");
      expect(report.items[0]?.sourcePath).toBe("skills/ui-audit");
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("distinguishes exists-same, exists-conflict, and frontmatter name conflicts without overwriting", async () => {
    const tmpDir = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-skills-exists-")
    );

    try {
      const config = parseConfig({
        repos: { api: "https://example.com/api.git" },
      });

      await writeSkillFiles(tmpDir, "skills/same-skill", {
        "SKILL.md": makeSkillMd("same-skill", "Identical skill"),
        "notes.txt": "v1\n",
      });

      await writeSkillFiles(tmpDir, "skills/diff-skill", {
        "SKILL.md": makeSkillMd("diff-skill", "Home version"),
        "notes.txt": "home-content\n",
      });

      await writeSkillFiles(tmpDir, "skills/existing-alias", {
        "SKILL.md": makeSkillMd("shared-name", "Already owned by Home Repo"),
      });

      const apiDir = path.join(tmpDir, "repos/api");

      await writeSkillFiles(apiDir, ".claude/skills/same-skill", {
        "SKILL.md": makeSkillMd("same-skill", "Identical skill"),
        "notes.txt": "v1\n",
      });

      await writeSkillFiles(apiDir, ".claude/skills/diff-skill", {
        "SKILL.md": makeSkillMd("diff-skill", "Home version"),
        "notes.txt": "child-content\n",
      });

      await writeSkillFiles(apiDir, ".claude/skills/other-dir", {
        "SKILL.md": makeSkillMd("shared-name", "Collides on frontmatter name"),
      });

      const report = await importSkillsFromRepos(tmpDir, config, {
        apply: true,
      });

      const byDir = new Map(report.items.map((item) => [item.dirName, item]));
      expect(byDir.get("same-skill")?.status).toBe("exists-same");
      expect(byDir.get("diff-skill")?.status).toBe("exists-conflict");
      expect(byDir.get("other-dir")?.status).toBe("exists-conflict");
      expect(byDir.get("other-dir")?.detail).toContain("shared-name");

      expect(
        await readFile(
          path.join(tmpDir, "skills/diff-skill/notes.txt"),
          "utf-8"
        )
      ).toBe("home-content\n");
      expect(await pathExists(path.join(tmpDir, "skills/other-dir"))).toBe(
        false
      );
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("detects repo-conflict for identical and differing skills and allows selection via --repo and --skill", async () => {
    const tmpDir = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-skills-conflict-")
    );

    try {
      const config = parseConfig({
        repos: {
          alpha: "https://example.com/alpha.git",
          beta: "https://example.com/beta.git",
        },
      });

      const alphaDir = path.join(tmpDir, "repos/alpha");
      const betaDir = path.join(tmpDir, "repos/beta");

      const identicalSkill = makeSkillMd("release", "Run release steps");

      await writeSkillFiles(alphaDir, ".claude/skills/release", {
        "SKILL.md": identicalSkill,
      });
      await writeSkillFiles(betaDir, "skills/release", {
        "SKILL.md": identicalSkill,
      });

      await writeSkillFiles(alphaDir, ".claude/skills/review", {
        "SKILL.md": makeSkillMd("review", "Alpha review", "# Alpha\n"),
      });
      await writeSkillFiles(betaDir, ".claude/skills/review", {
        "SKILL.md": makeSkillMd("review", "Beta review", "# Beta\n"),
      });

      const report = await importSkillsFromRepos(tmpDir, config, {
        apply: true,
      });

      expect(report.items).toHaveLength(4);
      expect(
        report.items.every((item) => item.status === "repo-conflict")
      ).toBe(true);

      const releaseItems = report.items.filter(
        (item) => item.dirName === "release"
      );

      expect(releaseItems.every((i) => i.conflictContent === "same")).toBe(
        true
      );
      expect(releaseItems[0]?.detail).toContain("identical");

      const reviewItems = report.items.filter(
        (item) => item.dirName === "review"
      );

      expect(reviewItems.every((i) => i.conflictContent === "different")).toBe(
        true
      );
      expect(reviewItems[0]?.detail).toContain("differs");

      expect(await pathExists(path.join(tmpDir, "skills/release"))).toBe(false);
      expect(await pathExists(path.join(tmpDir, "skills/review"))).toBe(false);

      const filtered = await importSkillsFromRepos(tmpDir, config, {
        apply: true,
        repos: ["alpha"],
        skills: ["review"],
      });

      expect(filtered.items).toHaveLength(1);
      expect(filtered.items[0]?.status).toBe("imported");
      expect(filtered.items[0]?.repo).toBe("alpha");
      expect(
        await readFile(path.join(tmpDir, "skills/review/SKILL.md"), "utf-8")
      ).toContain("# Alpha");
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("flags invalid frontmatter and blocks symlink traversal outside repo or skill directory", async () => {
    const tmpDir = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-skills-safety-")
    );

    try {
      const homeDir = path.join(tmpDir, "home");
      const outsideSecretDir = path.join(tmpDir, "outside-secret");
      await mkdir(outsideSecretDir, { recursive: true });
      await writeFile(
        path.join(outsideSecretDir, "SKILL.md"),
        makeSkillMd("secret", "Outside secret skill"),
        "utf-8"
      );
      await writeFile(
        path.join(outsideSecretDir, "token.txt"),
        "super-secret\n",
        "utf-8"
      );

      const config = parseConfig({
        repos: { app: "https://example.com/app.git" },
      });

      const appDir = path.join(homeDir, "repos/app");

      await writeSkillFiles(appDir, ".claude/skills/bad-frontmatter", {
        "SKILL.md": "# No frontmatter\n",
      });

      await writeSkillFiles(appDir, ".claude/skills/missing-desc", {
        "SKILL.md": "---\nname: missing-desc\n---\n",
      });

      await symlink(
        outsideSecretDir,
        path.join(appDir, ".claude/skills/escape-dir")
      );

      await writeSkillFiles(appDir, ".claude/skills/escape-file", {
        "SKILL.md": makeSkillMd(
          "escape-file",
          "Contains escaping file symlink"
        ),
      });
      await symlink(
        path.relative(
          path.join(appDir, ".claude/skills/escape-file"),
          path.join(outsideSecretDir, "token.txt")
        ),
        path.join(appDir, ".claude/skills/escape-file/token.txt")
      );

      await writeSkillFiles(appDir, ".claude/skills/broken-link", {
        "SKILL.md": makeSkillMd("broken-link", "Contains broken symlink"),
      });
      await symlink(
        "./does-not-exist.txt",
        path.join(appDir, ".claude/skills/broken-link/dangling.txt")
      );

      const report = await importSkillsFromRepos(homeDir, config, {
        apply: true,
      });

      expect(report.hasErrors).toBe(false);
      expect(report.items).toHaveLength(5);
      expect(report.items.every((item) => item.status === "invalid")).toBe(
        true
      );

      const byDir = new Map(report.items.map((item) => [item.dirName, item]));
      expect(byDir.get("escape-dir")?.detail).toContain(
        "escapes repository root"
      );
      expect(byDir.get("escape-file")?.detail).toContain(
        "escapes skill directory"
      );
      expect(byDir.get("broken-link")?.detail).toContain("Broken symlink");

      expect(await pathExists(path.join(homeDir, "skills"))).toBe(false);
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("throws when --repo specifies an unregistered repository", async () => {
    const tmpDir = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-skills-unknown-")
    );

    try {
      const config = parseConfig({
        repos: { known: "https://example.com/known.git" },
      });

      let errorMessage: string | null = null;

      try {
        await importSkillsFromRepos(tmpDir, config, { repos: ["ghost"] });
      } catch (error) {
        errorMessage = error instanceof Error ? error.message : String(error);
      }

      expect(errorMessage).toContain("Unknown repository(ies): ghost");
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("deduplicates identical same-repo copies, skips managed copies, and flags differing same-repo copies", async () => {
    const tmpDir = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-skills-samerepo-")
    );

    try {
      const config = parseConfig({
        repos: { web: "https://example.com/web.git" },
      });

      const webDir = path.join(tmpDir, "repos/web");
      const sameSkill = makeSkillMd("same-copy", "Identical copy in two dirs");

      await writeSkillFiles(webDir, "skills/same-copy", {
        "SKILL.md": sameSkill,
      });
      await writeSkillFiles(webDir, ".claude/skills/same-copy", {
        "SKILL.md": sameSkill,
      });
      await writeSkillFiles(webDir, ".agents/skills/same-copy", {
        "SKILL.md": makeSkillMd("same-copy", "Stale managed copy"),
        [MANAGED_COPY_MARKER]: "managed-by-home-repo\n",
      });

      await writeSkillFiles(webDir, "skills/diverge-copy", {
        "SKILL.md": makeSkillMd("diverge-copy", "Version A", "# A\n"),
      });
      await writeSkillFiles(webDir, ".claude/skills/diverge-copy", {
        "SKILL.md": makeSkillMd("diverge-copy", "Version B", "# B\n"),
      });

      const report = await importSkillsFromRepos(tmpDir, config, {
        apply: true,
      });

      const sameItems = report.items.filter(
        (item) => item.dirName === "same-copy"
      );

      expect(sameItems).toHaveLength(1);
      expect(sameItems[0]?.status).toBe("imported");
      expect(sameItems[0]?.sourcePath).toBe("skills/same-copy");

      const divergeItems = report.items.filter(
        (item) => item.dirName === "diverge-copy"
      );

      expect(divergeItems).toHaveLength(2);
      expect(divergeItems.every((i) => i.status === "repo-conflict")).toBe(
        true
      );
      expect(divergeItems.every((i) => i.conflictContent === "different")).toBe(
        true
      );
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("excludes .git, .env, node_modules, .DS_Store, and .home-repo-managed while keeping .env.example", async () => {
    const tmpDir = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-skills-exclude-")
    );

    try {
      const config = parseConfig({
        repos: { app: "https://example.com/app.git" },
      });

      const appDir = path.join(tmpDir, "repos/app");

      await writeSkillFiles(appDir, "skills/clean-skill", {
        ".DS_Store": "junk",
        ".env": "SECRET=123\n",
        ".env.example": "SECRET=\n",
        ".env.local": "LOCAL=456\n",
        ".envrc": "export TOKEN=abc\n",
        ".git/HEAD": "ref: refs/heads/main\n",
        ".netrc": "machine example.com password secret\n",
        ".npmrc": "//registry.npmjs.org/:_authToken=secret\n",
        "SKILL.md": makeSkillMd("clean-skill", "Clean skill"),
        "node_modules/pkg/index.js": "export default 1;\n",
      });

      const applied = await importSkillsFromRepos(tmpDir, config, {
        apply: true,
      });

      expect(applied.items).toHaveLength(1);
      expect(applied.items[0]?.status).toBe("imported");

      const destDir = path.join(tmpDir, "skills/clean-skill");
      expect(await pathExists(path.join(destDir, "SKILL.md"))).toBe(true);
      expect(await pathExists(path.join(destDir, ".env.example"))).toBe(true);
      expect(await pathExists(path.join(destDir, ".git"))).toBe(false);
      expect(await pathExists(path.join(destDir, ".env"))).toBe(false);
      expect(await pathExists(path.join(destDir, ".env.local"))).toBe(false);
      expect(await pathExists(path.join(destDir, ".envrc"))).toBe(false);
      expect(await pathExists(path.join(destDir, ".npmrc"))).toBe(false);
      expect(await pathExists(path.join(destDir, ".netrc"))).toBe(false);
      expect(await pathExists(path.join(destDir, "node_modules"))).toBe(false);
      expect(await pathExists(path.join(destDir, ".DS_Store"))).toBe(false);
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("still detects Home Repo frontmatter name conflict when existing Home skill has an external symlink", async () => {
    const tmpDir = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-skills-home-link-")
    );

    try {
      const config = parseConfig({
        repos: { api: "https://example.com/api.git" },
      });

      await writeFile(path.join(tmpDir, "LICENSE"), "MIT\n", "utf-8");
      await writeSkillFiles(tmpDir, "skills/deploy", {
        "SKILL.md": makeSkillMd("deploy", "Home deploy skill"),
      });
      await symlink(
        "../../LICENSE",
        path.join(tmpDir, "skills/deploy/LICENSE")
      );

      await writeSkillFiles(path.join(tmpDir, "repos/api"), "skills/ship", {
        "SKILL.md": makeSkillMd("deploy", "Incoming duplicate frontmatter"),
      });

      const report = await importSkillsFromRepos(tmpDir, config, {
        apply: true,
      });

      expect(report.items).toHaveLength(1);
      expect(report.items[0]?.status).toBe("exists-conflict");
      expect(report.items[0]?.detail).toContain('frontmatter name "deploy"');
      expect(await pathExists(path.join(tmpDir, "skills/ship"))).toBe(false);
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("detects case-only directory collisions and cross-repo frontmatter name collisions", async () => {
    const tmpDir = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-skills-case-")
    );

    try {
      const config = parseConfig({
        repos: {
          alpha: "https://example.com/alpha.git",
          beta: "https://example.com/beta.git",
        },
      });

      await writeSkillFiles(tmpDir, "skills/home-case", {
        "SKILL.md": makeSkillMd("home-case", "Existing lowercase"),
      });

      await writeSkillFiles(
        path.join(tmpDir, "repos/alpha"),
        "skills/Home-Case",
        {
          "SKILL.md": makeSkillMd("home-case-upper", "Case collision"),
        }
      );

      await writeSkillFiles(path.join(tmpDir, "repos/alpha"), "skills/Deploy", {
        "SKILL.md": makeSkillMd("deploy-a", "Upper"),
      });
      await writeSkillFiles(path.join(tmpDir, "repos/beta"), "skills/deploy", {
        "SKILL.md": makeSkillMd("deploy-b", "Lower"),
      });

      await writeSkillFiles(path.join(tmpDir, "repos/alpha"), "skills/dir-a", {
        "SKILL.md": makeSkillMd("shared-fm", "From A"),
      });
      await writeSkillFiles(path.join(tmpDir, "repos/beta"), "skills/dir-b", {
        "SKILL.md": makeSkillMd("shared-fm", "From B"),
      });

      const report = await importSkillsFromRepos(tmpDir, config, {
        apply: true,
      });

      const byDir = new Map(report.items.map((item) => [item.dirName, item]));
      expect(byDir.get("Home-Case")?.status).toBe("exists-conflict");
      expect(byDir.get("Deploy")?.status).toBe("repo-conflict");
      expect(byDir.get("deploy")?.status).toBe("repo-conflict");
      expect(byDir.get("dir-a")?.status).toBe("repo-conflict");
      expect(byDir.get("dir-b")?.status).toBe("repo-conflict");
      expect(byDir.get("dir-a")?.detail).toContain(
        'frontmatter name "shared-fm"'
      );
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("rejects absolute symlinks, nested escaping symlinks, and handles symlinked scan dirs and unreadable entries", async () => {
    const tmpDir = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-skills-edge-")
    );

    const unreadablePaths: string[] = [];

    try {
      const homeDir = path.join(tmpDir, "home");
      const outsideDir = path.join(tmpDir, "outside");
      await mkdir(outsideDir, { recursive: true });
      await writeFile(path.join(outsideDir, "secret.txt"), "secret\n", "utf-8");

      const config = parseConfig({
        repos: { app: "https://example.com/app.git" },
      });

      const appDir = path.join(homeDir, "repos/app");

      await writeSkillFiles(appDir, "skills/good", {
        "SKILL.md": makeSkillMd("good-fm-name", "Valid skill"),
      });

      await writeSkillFiles(appDir, "skills/abs-link", {
        "SKILL.md": makeSkillMd("abs-link", "Has absolute symlink"),
        "target.txt": "ok\n",
      });
      await symlink(
        path.join(appDir, "skills/abs-link/target.txt"),
        path.join(appDir, "skills/abs-link/alias.txt")
      );

      await writeSkillFiles(appDir, "skills/nested-escape", {
        "SKILL.md": makeSkillMd("nested-escape", "Nested escaping symlink"),
      });
      await mkdir(path.join(appDir, "skills/nested-escape/sub/deep"), {
        recursive: true,
      });
      await symlink(
        path.relative(
          path.join(appDir, "skills/nested-escape/sub/deep"),
          path.join(outsideDir, "secret.txt")
        ),
        path.join(appDir, "skills/nested-escape/sub/deep/leak.txt")
      );

      await mkdir(path.join(appDir, "skills/dir-skill-md/sub"), {
        recursive: true,
      });
      await symlink("sub", path.join(appDir, "skills/dir-skill-md/SKILL.md"));

      await writeSkillFiles(appDir, "skills/unreadable", {
        "SKILL.md": makeSkillMd("unreadable", "Has unreadable file"),
        "locked.txt": "locked\n",
      });
      const lockedFile = path.join(appDir, "skills/unreadable/locked.txt");
      await chmod(lockedFile, 0o000);
      unreadablePaths.push(lockedFile);

      await mkdir(path.join(appDir, ".agents"), { recursive: true });
      await symlink("../skills", path.join(appDir, ".agents/skills"));

      await mkdir(path.join(appDir, ".claude"), { recursive: true });
      await symlink(outsideDir, path.join(appDir, ".claude/skills"));

      const report = await importSkillsFromRepos(homeDir, config);
      const byDir = new Map(report.items.map((item) => [item.dirName, item]));

      expect(byDir.get("good")?.status).toBe("candidate");
      expect(byDir.get("good")?.sourcePath).toBe("skills/good");
      expect(byDir.get("abs-link")?.status).toBe("invalid");
      expect(byDir.get("abs-link")?.detail).toContain("Absolute symlink");
      expect(byDir.get("nested-escape")?.status).toBe("invalid");
      expect(byDir.get("dir-skill-md")?.status).toBe("invalid");
      expect(byDir.get("unreadable")?.status).toBe("invalid");

      const byFrontmatterFilter = await importSkillsFromRepos(homeDir, config, {
        skills: ["good-fm-name", "nonexistent-skill"],
      });

      expect(byFrontmatterFilter.items).toHaveLength(1);
      expect(byFrontmatterFilter.items[0]?.dirName).toBe("good");
      expect(byFrontmatterFilter.unmatchedSkills).toEqual([
        "nonexistent-skill",
      ]);
    } finally {
      await Promise.all(
        unreadablePaths.map(async (p) => {
          await chmod(p, 0o644);
        })
      );
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("refuses to apply when Home Repo skills source directory symlinks outside root", async () => {
    const tmpDir = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-skills-dest-escape-")
    );

    try {
      const homeDir = path.join(tmpDir, "home");
      const outsideDir = path.join(tmpDir, "outside-skills");
      await mkdir(homeDir, { recursive: true });
      await mkdir(outsideDir, { recursive: true });
      await symlink(outsideDir, path.join(homeDir, "skills"));

      const config = parseConfig({
        repos: { app: "https://example.com/app.git" },
      });

      await writeSkillFiles(path.join(homeDir, "repos/app"), "skills/one", {
        "SKILL.md": makeSkillMd("one", "Test skill"),
      });

      let errorMessage: string | null = null;

      try {
        await importSkillsFromRepos(homeDir, config, { apply: true });
      } catch (error) {
        errorMessage = error instanceof Error ? error.message : String(error);
      }

      expect(errorMessage).toContain("resolves outside Home Repo root");
      expect(await pathExists(path.join(outsideDir, "one"))).toBe(false);
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("rejects symlinks to excluded files, preserves self-referencing relative symlinks, and reports copy failures cleanly", async () => {
    const tmpDir = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-skills-r124-")
    );

    const homeDir = path.join(tmpDir, "home");
    const homeSkillsDir = path.join(homeDir, "skills");

    try {
      const config = parseConfig({
        repos: { app: "https://example.com/app.git" },
      });

      const appDir = path.join(homeDir, "repos/app");

      await writeSkillFiles(appDir, "skills/excluded-link", {
        ".env": "SECRET=1\n",
        "SKILL.md": makeSkillMd("excluded-link", "Links to excluded env"),
      });
      await symlink(
        ".env",
        path.join(appDir, "skills/excluded-link/env-alias")
      );

      await writeSkillFiles(appDir, "skills/selfref", {
        "SKILL.md": makeSkillMd("selfref", "Self-referencing symlink"),
        "run.sh": "#!/bin/sh\necho hi\n",
      });
      await symlink(
        "../selfref/run.sh",
        path.join(appDir, "skills/selfref/alias.sh")
      );

      const applied = await importSkillsFromRepos(homeDir, config, {
        apply: true,
      });

      const byDir = new Map(applied.items.map((item) => [item.dirName, item]));
      expect(applied.hasErrors).toBe(false);
      expect(byDir.get("excluded-link")?.status).toBe("invalid");
      expect(byDir.get("excluded-link")?.detail).toContain("excluded path");
      expect(byDir.get("selfref")?.status).toBe("imported");
      expect(await readlink(path.join(homeSkillsDir, "selfref/alias.sh"))).toBe(
        "../selfref/run.sh"
      );

      await writeSkillFiles(appDir, "skills/fail-copy", {
        "SKILL.md": makeSkillMd("fail-copy", "Will fail to copy"),
      });

      await chmod(homeSkillsDir, 0o555);

      const failedReport = await importSkillsFromRepos(homeDir, config, {
        apply: true,
        skills: ["fail-copy"],
      });

      expect(failedReport.hasErrors).toBe(true);
      expect(failedReport.items).toHaveLength(1);
      expect(failedReport.items[0]?.status).toBe("failed");
      expect(await pathExists(path.join(homeSkillsDir, "fail-copy"))).toBe(
        false
      );
    } finally {
      if (await pathExists(homeSkillsDir)) {
        await chmod(homeSkillsDir, 0o755);
      }

      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("rejects directory-cycle symlinks, deduplicates trailing-slash scan dirs, and reports broken skills destination symlink clearly", async () => {
    const tmpDir = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-skills-cycles-")
    );

    try {
      const homeDir = path.join(tmpDir, "home");
      const appDir = path.join(homeDir, "repos/app");

      const config = parseConfig({
        repos: { app: "https://example.com/app.git" },
        skills: {
          mode: "symlink",
          targets: [".claude/skills/", ".agents/skills/"],
        },
      });

      const scanDirs = getSkillScanDirs(config);
      expect(scanDirs).toEqual(["skills", ".claude/skills", ".agents/skills"]);

      await writeSkillFiles(appDir, "skills/self-loop", {
        "SKILL.md": makeSkillMd("self-loop", "Contains self loop"),
      });
      await symlink(".", path.join(appDir, "skills/self-loop/loop"));

      await writeSkillFiles(appDir, "skills/parent-loop", {
        "SKILL.md": makeSkillMd("parent-loop", "Contains parent loop"),
        "nested/note.txt": "ok\n",
      });
      await symlink("..", path.join(appDir, "skills/parent-loop/nested/up"));

      await writeSkillFiles(appDir, "skills/clean-skill", {
        "SKILL.md": makeSkillMd("clean-skill", "Valid skill"),
      });

      const preview = await importSkillsFromRepos(homeDir, config);
      const byDir = new Map(preview.items.map((item) => [item.dirName, item]));

      expect(byDir.get("self-loop")?.status).toBe("invalid");
      expect(byDir.get("self-loop")?.detail).toContain("directory cycle");
      expect(byDir.get("parent-loop")?.status).toBe("invalid");
      expect(byDir.get("parent-loop")?.detail).toContain("directory cycle");
      expect(byDir.get("clean-skill")?.status).toBe("candidate");

      await symlink(
        path.join(tmpDir, "missing-target"),
        path.join(homeDir, "skills")
      );

      let brokenErr = "";

      try {
        await importSkillsFromRepos(homeDir, config, { apply: true });
      } catch (error) {
        brokenErr = error instanceof Error ? error.message : String(error);
      }

      expect(brokenErr).toContain("broken symlink");
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });
});
