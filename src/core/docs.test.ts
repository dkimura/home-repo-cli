import { describe, expect, test } from "bun:test";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { parseConfig } from "./config.ts";
import { applyDocsChanges, planDocsChanges } from "./docs.ts";
import {
  renderGitignoreBlock,
  syncGitignore,
  updateGitignoreContent,
} from "./gitignore.ts";

describe("gitignore management", () => {
  test("appends managed block and updates idempotently without touching custom lines", () => {
    const config = parseConfig({});
    const block = renderGitignoreBlock(config);
    expect(block).toContain("repos/");
    expect(block).toContain(".claude/skills/");

    const initial = "node_modules/\n.env\n";
    const first = updateGitignoreContent(initial, block);
    expect(first).toContain("node_modules/\n.env\n\n# home-repo:start");

    const updatedConfig = parseConfig({
      reposDir: "workspace",
      skills: { targets: [".agents/skills"] },
    });

    const second = updateGitignoreContent(
      first,
      renderGitignoreBlock(updatedConfig)
    );

    expect(second).toContain("node_modules/\n.env\n");
    expect(second).toContain("workspace/");
    expect(second).toContain(".agents/skills/");
    expect(second).not.toContain(".claude/skills/");
  });
});

describe("docs generation & progressive disclosure", () => {
  test("preserves manual AGENTS.md content and generates CLAUDE.md pointer", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "home-repo-docs-"));

    try {
      await writeFile(
        path.join(tmpDir, "AGENTS.md"),
        "# My Custom Home Repo\n\nAlways run tests before committing.\n",
        "utf-8"
      );

      const config = parseConfig({
        repos: {
          storefront: {
            description: "Next.js app. Read its AGENTS.md first.",
            url: "git@github.com:acme/storefront.git",
          },
        },
      });

      const changes = await planDocsChanges(tmpDir, config);
      await applyDocsChanges(changes);

      const agents = await readFile(path.join(tmpDir, "AGENTS.md"), "utf-8");
      expect(agents).toContain("Always run tests before committing.");
      expect(agents).toContain(
        "- **storefront** (Next.js app. Read its AGENTS.md first.): `repos/storefront`."
      );

      const claude = await readFile(path.join(tmpDir, "CLAUDE.md"), "utf-8");
      expect(claude.trim()).toBe("@AGENTS.md");

      const secondPlan = await planDocsChanges(tmpDir, config);
      expect(secondPlan.every((c) => c.action === "unchanged")).toBe(true);
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("splits into area files above threshold and cleans up stale generated files", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "home-repo-pd-"));

    try {
      const billingEntries: [string, { area: string; url: string }][] =
        Array.from({ length: 20 }, (_, idx) => [
          `billing-${idx + 1}`,
          {
            area: "billing",
            url: `https://example.com/billing-${idx + 1}.git`,
          },
        ]);

      const repoEntries: [string, { area: string; url: string }][] = [
        ["web", { area: "storefront", url: "https://example.com/web.git" }],
        ...billingEntries,
      ];

      const config = parseConfig({ repos: Object.fromEntries(repoEntries) });

      await applyDocsChanges(await planDocsChanges(tmpDir, config));

      const agents = await readFile(path.join(tmpDir, "AGENTS.md"), "utf-8");
      expect(agents).toContain(
        "- **billing**: see [docs/areas/billing.md](docs/areas/billing.md) (20 repos)"
      );
      expect(agents).toContain(
        "- **storefront**: see [docs/areas/storefront.md](docs/areas/storefront.md) (1 repo)"
      );

      const billingDoc = await readFile(
        path.join(tmpDir, "docs/areas/billing.md"),
        "utf-8"
      );

      expect(billingDoc).toContain("<!-- home-repo:generated -->");
      expect(billingDoc).toContain("- **billing-1**: `repos/billing-1`");
      expect(billingDoc).toContain("- **billing-20**: `repos/billing-20`");

      const manualPath = path.join(tmpDir, "docs/areas/README.md");
      await writeFile(manualPath, "# Manual Notes\n", "utf-8");

      const smallConfig = parseConfig({
        repos: {
          inv: { area: "billing", url: "https://example.com/inv.git" },
        },
      });

      const shrinkPlan = await planDocsChanges(tmpDir, smallConfig);
      expect(shrinkPlan.filter((c) => c.action === "delete")).toHaveLength(2);
      await applyDocsChanges(shrinkPlan);

      expect(await readFile(manualPath, "utf-8")).toBe("# Manual Notes\n");
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("creates CLAUDE.md as a symlink when claude is symlink", async () => {
    const tmpDir = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-claude-sym-")
    );

    try {
      const config = parseConfig({
        claude: "symlink",
      });

      const firstPlan = await planDocsChanges(tmpDir, config);
      await applyDocsChanges(firstPlan);

      const claudePath = path.join(tmpDir, "CLAUDE.md");
      const linkStat = await lstat(claudePath);
      expect(linkStat.isSymbolicLink()).toBe(true);
      expect(await readlink(claudePath)).toBe("AGENTS.md");

      const secondPlan = await planDocsChanges(tmpDir, config);
      expect(secondPlan.every((c) => c.action === "unchanged")).toBe(true);
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("refuses to overwrite a non-generated hand-written area doc", async () => {
    const tmpDir = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-manual-area-")
    );

    try {
      const manualPath = path.join(tmpDir, "docs/areas/billing.md");
      await mkdir(path.dirname(manualPath), { recursive: true });
      await writeFile(
        manualPath,
        "# Billing Architecture\n\nHand-written notes.\n",
        "utf-8"
      );

      const repos = Object.fromEntries(
        Array.from({ length: 21 }, (_, idx) => [
          `svc-${idx + 1}`,
          { area: "billing", url: `https://example.com/svc-${idx + 1}.git` },
        ])
      );

      const config = parseConfig({ repos });

      let caught: string | null = null;

      try {
        await planDocsChanges(tmpDir, config);
      } catch (error) {
        caught = error instanceof Error ? error.message : String(error);
      }

      expect(caught).toContain("Refusing to overwrite non-generated area doc");
      expect(await readFile(manualPath, "utf-8")).toBe(
        "# Billing Architecture\n\nHand-written notes.\n"
      );
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("normalizes ./ prefixes in .gitignore, handles CRLF and fenced code markers, sanitizes descriptions, and supports claude mirror", async () => {
    const tmpDir = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-docs-edge-")
    );

    try {
      const config = parseConfig({
        claude: "mirror",
        reposDir: "./repos",
        skills: {
          mode: "symlink",
          targets: ["./.claude/skills", ".agents/skills"],
        },
        repos: {
          app: {
            description:
              "Line one\n<!-- home-repo:other-repos:end --> line two",
            url: "https://example.com/app.git",
          },
        },
      });

      const gitignore = await syncGitignore(tmpDir, config);
      expect(gitignore.changed).toBe(true);

      const ignoreText = await readFile(
        path.join(tmpDir, ".gitignore"),
        "utf-8"
      );

      expect(ignoreText).toContain("repos/\n");
      expect(ignoreText).not.toContain("./repos/");
      expect(ignoreText).toContain(".claude/skills/\n");
      expect(ignoreText).not.toContain("./.claude/skills/");

      const agentsPath = path.join(tmpDir, "AGENTS.md");

      await writeFile(
        agentsPath,
        ["# Notes", "", "Manual CRLF instructions.", ""].join("\r\n"),
        "utf-8"
      );

      const plan = await planDocsChanges(tmpDir, config);
      await applyDocsChanges(plan);

      const agentsAfter = await readFile(agentsPath, "utf-8");
      expect(agentsAfter).toContain(
        "Line one home-repo:other-repos:end line two"
      );
      expect(agentsAfter).not.toContain("\r\n\r\r\n");

      const claudeAfter = await readFile(
        path.join(tmpDir, "CLAUDE.md"),
        "utf-8"
      );

      expect(claudeAfter).toContain("## Other Repos");
      expect(claudeAfter).toContain("**app**");

      const secondPlan = await planDocsChanges(tmpDir, config);
      expect(secondPlan.every((change) => change.action === "unchanged")).toBe(
        true
      );
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("propagates non-ENOENT error in planClaudeSymlinkChange instead of replacing CLAUDE.md", async () => {
    const tmpDir = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-claude-dir-")
    );

    try {
      const claudeDir = path.join(tmpDir, "CLAUDE.md");
      await mkdir(claudeDir, { recursive: true });

      const config = parseConfig({ claude: "symlink" });
      let errMsg = "";

      try {
        await planDocsChanges(tmpDir, config);
      } catch (error) {
        errMsg = error instanceof Error ? error.message : String(error);
      }

      expect(errMsg).toContain("EISDIR");
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("preserves UTF-8 BOM and mixed line endings, rejects ambiguous prose+fenced markers safely, updates blocks after list fences, and recreates case-renamed area docs", async () => {
    const tmpDir = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-docs-markers-")
    );

    try {
      const config = parseConfig({
        claude: false,
        repos: { app: "https://example.com/app.git" },
      });

      const agentsPath = path.join(tmpDir, "AGENTS.md");

      const bomDoc =
        "\uFEFF<!-- home-repo:other-repos:start -->\nold\n<!-- home-repo:other-repos:end -->\n";

      await writeFile(agentsPath, bomDoc, "utf-8");

      const bomPlan = await planDocsChanges(tmpDir, config);
      await applyDocsChanges(bomPlan);

      const afterBom = await readFile(agentsPath, "utf-8");
      expect(
        afterBom.startsWith("\uFEFF<!-- home-repo:other-repos:start -->")
      ).toBe(true);
      expect(afterBom).toContain("**app**");
      expect(afterBom).not.toContain("\nold\n");

      const ambiguousDoc = [
        "# Guide",
        "",
        "Do not edit `<!-- home-repo:other-repos:start -->`.",
        "",
        "```markdown",
        "<!-- home-repo:other-repos:start -->",
        "<!-- home-repo:other-repos:end -->",
        "```",
        "",
      ].join("\n");

      await writeFile(agentsPath, ambiguousDoc, "utf-8");
      let ambiguousErr = "";

      try {
        await planDocsChanges(tmpDir, config);
      } catch (error) {
        ambiguousErr = error instanceof Error ? error.message : String(error);
      }

      expect(ambiguousErr).toContain("Malformed agent doc markers");

      const listFenceWithManagedBlock = [
        "# Guide",
        "",
        "- ```sh",
        "  echo hi",
        "  ```",
        "",
        "<!-- home-repo:other-repos:start -->",
        "## Other Repos",
        "",
        "- **stale-repo**: `repos/stale-repo`",
        "<!-- home-repo:other-repos:end -->",
        "",
      ].join("\n");

      await writeFile(agentsPath, listFenceWithManagedBlock, "utf-8");

      const firstPlan = await planDocsChanges(tmpDir, config);
      await applyDocsChanges(firstPlan);

      const afterFirst = await readFile(agentsPath, "utf-8");
      expect(afterFirst).not.toContain("stale-repo");
      expect(afterFirst).toContain("**app**");

      const secondPlan = await planDocsChanges(tmpDir, config);
      expect(secondPlan.every((change) => change.action === "unchanged")).toBe(
        true
      );

      const mixedDoc =
        "# Title\r\n\nParagraph with LF\n\r\n<!-- home-repo:other-repos:start -->\r\nold\r\n<!-- home-repo:other-repos:end -->\r\nFooter\n";

      await writeFile(agentsPath, mixedDoc, "utf-8");
      const mixedPlan = await planDocsChanges(tmpDir, config);
      await applyDocsChanges(mixedPlan);

      const afterMixed = await readFile(agentsPath, "utf-8");
      expect(
        afterMixed.startsWith("# Title\r\n\nParagraph with LF\n\r\n")
      ).toBe(true);
      expect(afterMixed.endsWith("\r\nFooter\n")).toBe(true);

      const manyRepos = Object.fromEntries(
        Array.from({ length: 21 }, (_, idx) => [
          `svc-${idx + 1}`,
          { area: "backend", url: `https://example.com/svc-${idx + 1}.git` },
        ])
      );

      const areaConfig = parseConfig({ claude: false, repos: manyRepos });
      const initAreaPlan = await planDocsChanges(tmpDir, areaConfig);
      await applyDocsChanges(initAreaPlan);

      const generatedContent = await readFile(
        path.join(tmpDir, "docs/areas/backend.md"),
        "utf-8"
      );

      await rm(path.join(tmpDir, "docs/areas/backend.md"));
      await writeFile(
        path.join(tmpDir, "docs/areas/Backend.MD"),
        generatedContent,
        "utf-8"
      );

      const renamePlan = await planDocsChanges(tmpDir, areaConfig);
      await applyDocsChanges(renamePlan);

      const finalContent = await readFile(
        path.join(tmpDir, "docs/areas/backend.md"),
        "utf-8"
      );

      expect(finalContent).toBe(generatedContent);
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });
});
