import { describe, expect, test } from "bun:test";
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { homeRepoConfigSchema } from "./config.ts";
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
      const config = homeRepoConfigSchema.parse({});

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
      const config = homeRepoConfigSchema.parse({});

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
      const config = homeRepoConfigSchema.parse({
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
});
