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
import {
  listSkillsWithStatus,
  MANAGED_COPY_MARKER,
  syncSkills,
  validateSkills,
} from "./skills.ts";

const writeSkill = async (
  rootDir: string,
  dirName: string,
  content: string
) => {
  const dir = path.join(rootDir, "skills", dirName);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "SKILL.md"), content, "utf-8");
};

const pathExists = async (target: string) => {
  try {
    await access(target);

    return true;
  } catch {
    return false;
  }
};

describe("skills validation", () => {
  test("detects missing SKILL.md, missing frontmatter fields, and duplicate names", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "home-repo-skills-"));

    try {
      const config = parseConfig({});

      await writeSkill(
        tmpDir,
        "good-skill",
        "---\nname: shared-lint\ndescription: Run repo linters\n---\n# Body\n"
      );
      await writeSkill(
        tmpDir,
        "z-dup-skill",
        "---\nname: shared-lint\ndescription: Duplicate name\n---\n"
      );
      await writeSkill(
        tmpDir,
        "incomplete-skill",
        "---\nname: only-name\n---\n"
      );
      await mkdir(path.join(tmpDir, "skills/empty-skill"), { recursive: true });

      const { issues, skills } = await validateSkills(tmpDir, config);
      expect(skills).toHaveLength(4);
      expect(issues).toHaveLength(3);
      expect(
        issues.some(
          (i) =>
            i.skill === "empty-skill" && i.message.includes("Missing SKILL.md")
        )
      ).toBe(true);
      expect(
        issues.some(
          (i) =>
            i.skill === "incomplete-skill" &&
            i.message.includes("missing required field: description")
        )
      ).toBe(true);
      expect(
        issues.some(
          (i) =>
            i.skill === "z-dup-skill" &&
            i.message.includes("Duplicate skill name")
        )
      ).toBe(true);
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });
});

describe("skills sync", () => {
  test("creates relative symlinks, preserves unmanaged external skills, and prunes stale managed links", async () => {
    const tmpDir = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-skills-sym-")
    );

    try {
      const config = parseConfig({});

      await writeSkill(
        tmpDir,
        "code-review",
        "---\nname: code-review\ndescription: Review PRs\n---\n"
      );

      const externalDir = path.join(tmpDir, ".claude/skills/external-market");
      await mkdir(externalDir, { recursive: true });
      await writeFile(
        path.join(externalDir, "SKILL.md"),
        "external\n",
        "utf-8"
      );

      const conflictDir = path.join(tmpDir, ".agents/skills/code-review");
      await mkdir(conflictDir, { recursive: true });
      await writeFile(path.join(conflictDir, "custom.txt"), "keep\n", "utf-8");

      const first = await syncSkills(tmpDir, config, { prune: true });
      expect(
        first.find(
          (a) => a.skill === "code-review" && a.target === ".claude/skills"
        )?.action
      ).toBe("linked");
      expect(
        first.find(
          (a) => a.skill === "code-review" && a.target === ".agents/skills"
        )?.action
      ).toBe("skipped-conflict");

      const linkStat = await lstat(
        path.join(tmpDir, ".claude/skills/code-review")
      );

      expect(linkStat.isSymbolicLink()).toBe(true);

      expect(await pathExists(path.join(externalDir, "SKILL.md"))).toBe(true);

      const listed = await listSkillsWithStatus(tmpDir, config);
      expect(listed).toHaveLength(1);
      expect(
        listed[0]?.targets.find((t) => t.target === ".claude/skills")?.state
      ).toBe("synced");
      expect(
        listed[0]?.targets.find((t) => t.target === ".agents/skills")?.state
      ).toBe("conflict");

      const second = await syncSkills(tmpDir, config, { prune: true });
      expect(
        second.find(
          (a) => a.skill === "code-review" && a.target === ".claude/skills"
        )?.action
      ).toBe("unchanged");

      await rm(path.join(tmpDir, "skills/code-review"), {
        force: true,
        recursive: true,
      });

      const pruned = await syncSkills(tmpDir, config, { prune: true });
      expect(
        pruned.find(
          (a) => a.skill === "code-review" && a.target === ".claude/skills"
        )?.action
      ).toBe("pruned");
      expect(
        await pathExists(path.join(tmpDir, ".claude/skills/code-review"))
      ).toBe(false);
      expect(await pathExists(path.join(externalDir, "SKILL.md"))).toBe(true);
      expect(await pathExists(path.join(conflictDir, "custom.txt"))).toBe(true);
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("copy mode copies skill files with marker and prunes managed copies", async () => {
    const tmpDir = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-skills-copy-")
    );

    try {
      const config = parseConfig({
        skills: {
          mode: "copy",
          targets: [".claude/skills"],
        },
      });

      await writeSkill(
        tmpDir,
        "deploy",
        "---\nname: deploy\ndescription: Deploy services\n---\n# Deploy\n"
      );

      const synced = await syncSkills(tmpDir, config);
      expect(synced[0]?.action).toBe("copied");
      expect(
        await readFile(
          path.join(tmpDir, ".claude/skills/deploy/SKILL.md"),
          "utf-8"
        )
      ).toContain("# Deploy");
      expect(
        await pathExists(
          path.join(tmpDir, ".claude/skills/deploy", MANAGED_COPY_MARKER)
        )
      ).toBe(true);

      const second = await syncSkills(tmpDir, config);
      expect(second[0]?.action).toBe("unchanged");

      const drySecond = await syncSkills(tmpDir, config, { dryRun: true });
      expect(drySecond[0]?.action).toBe("unchanged");

      await writeSkill(
        tmpDir,
        "deploy",
        "---\nname: deploy\ndescription: Deploy services v2\n---\n# Deploy v2\n"
      );

      const listedOutdated = await listSkillsWithStatus(tmpDir, config);
      expect(listedOutdated[0]?.targets[0]?.state).toBe("outdated");

      const dryUpdate = await syncSkills(tmpDir, config, { dryRun: true });
      expect(dryUpdate[0]?.action).toBe("would-copy");

      const updated = await syncSkills(tmpDir, config);
      expect(updated[0]?.action).toBe("copied");
      expect(
        await readFile(
          path.join(tmpDir, ".claude/skills/deploy/SKILL.md"),
          "utf-8"
        )
      ).toContain("# Deploy v2");

      await writeFile(
        path.join(tmpDir, ".claude/skills/deploy", MANAGED_COPY_MARKER),
        "managed-by-home-repo\n",
        "utf-8"
      );
      const legacyStatus = await listSkillsWithStatus(tmpDir, config);
      expect(legacyStatus[0]?.targets[0]?.state).toBe("outdated");

      const upgraded = await syncSkills(tmpDir, config);
      expect(upgraded[0]?.action).toBe("copied");

      await mkdir(path.join(tmpDir, "skills/deploy/scripts"), {
        recursive: true,
      });
      await writeFile(
        path.join(tmpDir, "skills/deploy/scripts/run.sh"),
        "#!/bin/sh\necho ok\n",
        "utf-8"
      );
      await symlink(
        "scripts/run.sh",
        path.join(tmpDir, "skills/deploy/run-link.sh")
      );

      const withLink = await syncSkills(tmpDir, config);
      expect(withLink[0]?.action).toBe("copied");
      expect(
        await readlink(path.join(tmpDir, ".claude/skills/deploy/run-link.sh"))
      ).toBe("scripts/run.sh");

      const afterLinkSecond = await syncSkills(tmpDir, config);
      expect(afterLinkSecond[0]?.action).toBe("unchanged");

      await chmod(path.join(tmpDir, "skills/deploy/scripts/run.sh"), 0o755);
      const afterChmodList = await listSkillsWithStatus(tmpDir, config);
      expect(afterChmodList[0]?.targets[0]?.state).toBe("outdated");

      const afterChmodSync = await syncSkills(tmpDir, config);
      expect(afterChmodSync[0]?.action).toBe("copied");

      await rm(path.join(tmpDir, "skills/deploy"), {
        force: true,
        recursive: true,
      });

      const pruned = await syncSkills(tmpDir, config, { prune: true });
      expect(pruned[0]?.action).toBe("pruned");
      expect(await pathExists(path.join(tmpDir, ".claude/skills/deploy"))).toBe(
        false
      );
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("skips invalid skills without linking them and preserves existing managed targets on prune", async () => {
    const tmpDir = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-skills-invalid-")
    );

    try {
      const config = parseConfig({
        skills: {
          mode: "symlink",
          targets: [".claude/skills"],
        },
      });

      await writeSkill(
        tmpDir,
        "valid-skill",
        "---\nname: valid-skill\ndescription: Works\n---\n# Valid\n"
      );
      await writeSkill(
        tmpDir,
        "broken-skill",
        "---\nname: broken-skill\n---\n# Missing description\n"
      );

      const first = await syncSkills(tmpDir, config, { prune: true });
      expect(first.find((a) => a.skill === "valid-skill")?.action).toBe(
        "linked"
      );
      expect(first.find((a) => a.skill === "broken-skill")?.action).toBe(
        "skipped-invalid"
      );
      expect(
        await pathExists(path.join(tmpDir, ".claude/skills/broken-skill"))
      ).toBe(false);

      await writeSkill(
        tmpDir,
        "valid-skill",
        "---\nname: valid-skill\n---\n# Temporarily broken frontmatter\n"
      );

      const afterBreak = await syncSkills(tmpDir, config, { prune: true });
      expect(afterBreak.find((a) => a.skill === "valid-skill")?.action).toBe(
        "skipped-invalid"
      );
      expect(
        afterBreak.some(
          (a) => a.skill === "valid-skill" && a.action === "pruned"
        )
      ).toBe(false);
      expect(
        await pathExists(path.join(tmpDir, ".claude/skills/valid-skill"))
      ).toBe(true);
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("migrates cleanly between symlink and copy modes, preserves BOM frontmatter, rejects whitespace-only fields, and propagates ENOTDIR", async () => {
    const tmpDir = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-skills-migrate-")
    );

    try {
      await writeSkill(
        tmpDir,
        "bom-skill",
        "\uFEFF---  \nname:  bom-skill \ndescription:  Handles BOM and trailing spaces \n---  \n# BOM\n"
      );
      await writeSkill(
        tmpDir,
        "blank-fields",
        "---\nname: '   '\ndescription: '   '\n---\n# Blank\n"
      );

      const symlinkConfig = parseConfig({
        skills: { mode: "symlink", targets: [".claude/skills"] },
      });

      const copyConfig = parseConfig({
        skills: { mode: "copy", targets: [".claude/skills"] },
      });

      const validated = await validateSkills(tmpDir);
      expect(
        validated.issues.some((issue) => issue.skill === "blank-fields")
      ).toBe(true);
      expect(
        validated.issues.some((issue) => issue.skill === "bom-skill")
      ).toBe(false);

      const firstLink = await syncSkills(tmpDir, symlinkConfig);
      expect(firstLink.find((a) => a.skill === "bom-skill")?.action).toBe(
        "linked"
      );

      const toCopyStatus = await listSkillsWithStatus(tmpDir, copyConfig);
      expect(
        toCopyStatus.find((s) => s.dirName === "bom-skill")?.targets[0]?.state
      ).toBe("outdated");

      const migratedToCopy = await syncSkills(tmpDir, copyConfig);
      expect(migratedToCopy.find((a) => a.skill === "bom-skill")?.action).toBe(
        "copied"
      );

      const copiedStat = await lstat(
        path.join(tmpDir, ".claude/skills/bom-skill")
      );

      expect(copiedStat.isSymbolicLink()).toBe(false);
      expect(copiedStat.isDirectory()).toBe(true);

      const toSymlinkStatus = await listSkillsWithStatus(tmpDir, symlinkConfig);
      expect(
        toSymlinkStatus.find((s) => s.dirName === "bom-skill")?.targets[0]
          ?.state
      ).toBe("outdated");

      const migratedToSymlink = await syncSkills(tmpDir, symlinkConfig);
      expect(
        migratedToSymlink.find((a) => a.skill === "bom-skill")?.action
      ).toBe("linked");

      const relinkedStat = await lstat(
        path.join(tmpDir, ".claude/skills/bom-skill")
      );

      expect(relinkedStat.isSymbolicLink()).toBe(true);

      await writeSkill(
        tmpDir,
        "other-skill",
        "---\nname: other-skill\ndescription: Another skill\n---\n# Other\n"
      );

      await rm(path.join(tmpDir, ".claude/skills/bom-skill"));
      await symlink(
        "../../skills/other-skill",
        path.join(tmpDir, ".claude/skills/bom-skill")
      );

      const manualCrossSkillList = await listSkillsWithStatus(
        tmpDir,
        symlinkConfig
      );

      expect(
        manualCrossSkillList.find((s) => s.dirName === "bom-skill")?.targets[0]
          ?.state
      ).toBe("conflict");

      const manualCrossSkillDryRun = await syncSkills(tmpDir, symlinkConfig, {
        dryRun: true,
      });

      expect(
        manualCrossSkillDryRun.find((a) => a.skill === "bom-skill")?.action
      ).toBe("skipped-conflict");

      const manualCrossSkillSymlink = await syncSkills(tmpDir, symlinkConfig);
      expect(
        manualCrossSkillSymlink.find((a) => a.skill === "bom-skill")?.action
      ).toBe("skipped-conflict");

      const manualCrossSkillSync = await syncSkills(tmpDir, copyConfig);
      expect(
        manualCrossSkillSync.find((a) => a.skill === "bom-skill")?.action
      ).toBe("skipped-conflict");

      await writeFile(
        path.join(tmpDir, "skills/other-skill/tool.sh"),
        "#!/bin/sh\necho ok\n",
        "utf-8"
      );
      await chmod(path.join(tmpDir, "skills/other-skill/tool.sh"), 0o655);

      const firstOtherCopy = await syncSkills(tmpDir, copyConfig);
      expect(
        firstOtherCopy.find((a) => a.skill === "other-skill")?.action
      ).toBe("copied");

      await chmod(path.join(tmpDir, "skills/other-skill/tool.sh"), 0o755);

      const afterOwnerExecList = await listSkillsWithStatus(tmpDir, copyConfig);
      expect(
        afterOwnerExecList.find((s) => s.dirName === "other-skill")?.targets[0]
          ?.state
      ).toBe("outdated");

      const afterOwnerExecSync = await syncSkills(tmpDir, copyConfig);
      expect(
        afterOwnerExecSync.find((a) => a.skill === "other-skill")?.action
      ).toBe("copied");

      await rm(path.join(tmpDir, ".claude/skills"), {
        force: true,
        recursive: true,
      });
      await mkdir(path.join(tmpDir, ".claude"), { recursive: true });
      await writeFile(
        path.join(tmpDir, ".claude/skills"),
        "not a dir",
        "utf-8"
      );

      let enotdirErr = "";

      try {
        await listSkillsWithStatus(tmpDir, symlinkConfig);
      } catch (error) {
        enotdirErr = error instanceof Error ? error.message : String(error);
      }

      expect(enotdirErr).toContain("ENOTDIR");
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test.skipIf(process.platform === "win32")(
    "preserves private directory permissions in copy mode",
    async () => {
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), "home-repo-perms-"));

      try {
        await writeSkill(
          tmpDir,
          "private-skill",
          `---
name: private-skill
description: Private skill
---

# Private
`
        );

        const skillRoot = path.join(tmpDir, "skills/private-skill");
        const nestedDir = path.join(skillRoot, "secrets");
        await mkdir(nestedDir, { mode: 0o700 });
        await writeFile(path.join(nestedDir, "note.txt"), "top-secret\n", {
          mode: 0o600,
        });
        await chmod(skillRoot, 0o700);
        await chmod(nestedDir, 0o700);

        const copyConfig = parseConfig({
          skills: { mode: "copy", targets: [".claude/skills"] },
        });

        const actions = await syncSkills(tmpDir, copyConfig);
        expect(actions[0]?.action).toBe("copied");

        const copiedRoot = path.join(tmpDir, ".claude/skills/private-skill");
        const copiedNested = path.join(copiedRoot, "secrets");
        const copiedFile = path.join(copiedNested, "note.txt");

        const rootStat = await lstat(copiedRoot);
        const nestedStat = await lstat(copiedNested);
        const fileStat = await lstat(copiedFile);

        expect(rootStat.mode % 0o1000).toBe(0o700);
        expect(nestedStat.mode % 0o1000).toBe(0o700);
        expect(fileStat.mode % 0o1000).toBe(0o600);
      } finally {
        await rm(tmpDir, { force: true, recursive: true });
      }
    }
  );

  test("bundled repository Agent Skill (skills/home-repo/SKILL.md) passes validateSkills", async () => {
    const repoRoot = path.resolve(import.meta.dir, "../..");
    const { issues, skills } = await validateSkills(repoRoot, parseConfig({}));

    expect(issues).toEqual([]);
    const homeRepoSkill = skills.find((s) => s.dirName === "home-repo");
    expect(homeRepoSkill).toBeDefined();
    expect(homeRepoSkill?.name).toBe("home-repo");
  });
});
