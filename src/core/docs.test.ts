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
import { renderGitignoreBlock, updateGitignoreContent } from "./gitignore.ts";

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
});
