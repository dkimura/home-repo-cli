import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  areGitUrlsEquivalent,
  inferRepoNameFromUrl,
  isInsideOrSameDir,
  isSafeRelativePath,
  normalizeGitUrl,
  redactGitUrl,
  resolveSafePath,
} from "../utils/paths.ts";
import {
  appendReposToConfigFile,
  appendRepoToConfigFile,
  generateConfigJsonSchema,
  homeRepoConfigSchema,
  parseConfig,
  parseConfigYaml,
  removeRepoFromConfigFile,
  renderInitialConfigYaml,
  validateCandidateRepoAddition,
} from "./config.ts";

describe("paths utilities", () => {
  test("inferRepoNameFromUrl extracts name from SSH, HTTPS, and local paths", () => {
    expect(inferRepoNameFromUrl("git@github.com:acme/storefront.git")).toBe(
      "storefront"
    );
    expect(
      inferRepoNameFromUrl("https://github.com/acme/payments-api.git")
    ).toBe("payments-api");
    expect(
      inferRepoNameFromUrl("https://github.com/acme/internal-tools/")
    ).toBe("internal-tools");
    expect(inferRepoNameFromUrl("/workspace/bare/my-service.git")).toBe(
      "my-service"
    );
    expect(
      inferRepoNameFromUrl("https://github.com/acme/repo.git?ref=main#readme")
    ).toBe("repo");
    expect(inferRepoNameFromUrl(String.raw`C:\repos\my-app.git`)).toBe(
      "my-app"
    );
    expect(() => inferRepoNameFromUrl("https://github.com/")).toThrow();
    expect(() =>
      inferRepoNameFromUrl("https://user:secret@github.com/")
    ).toThrow("https://github.com/");
    expect(
      redactGitUrl(
        "https://user:p@ssword@host:badport/org/repo.git?token=1#frag"
      )
    ).toBe("https://host:badport/org/repo.git");
    expect(
      redactGitUrl("custom+git://user:secret@example.com/org/repo.git")
    ).toBe("custom+git://example.com/org/repo.git");
  });

  test("resolveSafePath and isInsideOrSameDir permit filenames starting with '..'", () => {
    const base = "/workspace/home-repo";

    expect(isSafeRelativePath("..config")).toBe(true);
    expect(resolveSafePath(base, "..config")).toBe(
      "/workspace/home-repo/..config"
    );
    expect(isInsideOrSameDir("/workspace/home-repo/..config", base)).toBe(true);
    expect(isInsideOrSameDir("/workspace/home-repo-other", base)).toBe(false);
    expect(isInsideOrSameDir("/workspace", base)).toBe(false);
  });

  test("isSafeRelativePath rejects traversal and absolute paths", () => {
    expect(isSafeRelativePath("repos")).toBe(true);
    expect(isSafeRelativePath("docs/areas")).toBe(true);
    expect(isSafeRelativePath("../outside")).toBe(false);
    expect(isSafeRelativePath("repos/../../etc")).toBe(false);
    expect(isSafeRelativePath("/etc/passwd")).toBe(false);
    expect(isSafeRelativePath("")).toBe(false);
  });

  test("resolveSafePath throws when escaping base directory", () => {
    expect(() => resolveSafePath("/workspace/home", "../escape")).toThrow();
    expect(resolveSafePath("/workspace/home", "repos/app")).toBe(
      "/workspace/home/repos/app"
    );
  });

  test("normalizeGitUrl and areGitUrlsEquivalent match equivalent SSH, HTTPS, and local URLs", () => {
    expect(
      areGitUrlsEquivalent(
        "git@github.com:acme/storefront.git",
        "https://github.com/acme/storefront"
      )
    ).toBe(true);
    expect(
      areGitUrlsEquivalent(
        "ssh://git@GitHub.com:22/acme/storefront.git",
        "https://github.com/acme/storefront/"
      )
    ).toBe(true);
    expect(
      areGitUrlsEquivalent(
        "ssh://git@github.com:2222/acme/storefront.git",
        "https://github.com/acme/storefront.git"
      )
    ).toBe(false);
    expect(
      areGitUrlsEquivalent(
        "git@github.com:acme/storefront.git",
        "git@github.com:other/storefront.git"
      )
    ).toBe(false);
    expect(
      areGitUrlsEquivalent(
        "file:///workspace/remotes/app.git",
        "/workspace/remotes/app.git/"
      )
    ).toBe(true);
    expect(
      areGitUrlsEquivalent(
        "git@example.test:team/app.git",
        "git@example.test:/team/app.git"
      )
    ).toBe(false);
    expect(
      areGitUrlsEquivalent(
        "https://example.test/team/app?a=1",
        "https://example.test/team/app?a=2"
      )
    ).toBe(false);
    expect(
      redactGitUrl("https://user:secret-token@github.com/acme/app.git?foo=bar")
    ).toBe("https://github.com/acme/app.git");
    expect(normalizeGitUrl("https://github.com/acme/storefront.git")).toBe(
      "remote:github.com/acme/storefront"
    );
  });
});

describe("homeRepoConfigSchema", () => {
  test("applies defaults for minimal config and renders minimal initial YAML", () => {
    const config = parseConfig({});
    expect(config.reposDir).toBe("repos");
    expect(config.claude).toBe("pointer");
    expect(config.skills).toEqual({
      mode: "symlink",
      targets: [".claude/skills", ".agents/skills"],
    });
    expect(config.repos).toEqual([]);

    expect(renderInitialConfigYaml()).toBe("repos: {}\n");
    expect(renderInitialConfigYaml({ enableClaude: false })).toBe(
      "claude: false\nrepos: {}\n"
    );
  });

  test("parses repo URL shorthand, detailed entries, and preserves numeric key declaration order", () => {
    const rawYaml = [
      "repos:",
      "  web: git@github.com:acme/web.git",
      '  "2024":',
      "    url: git@github.com:acme/archive-2024.git",
      "    area: archive",
      "    description: Archive repo",
      "  api: git@github.com:acme/api.git",
      "",
    ].join("\n");

    const config = parseConfigYaml(rawYaml);
    expect(config.repos.map((r) => r.name)).toEqual(["web", "2024", "api"]);
    expect(config.repos[0]).toEqual({
      name: "web",
      url: "git@github.com:acme/web.git",
    });
    expect(config.repos[1]).toEqual({
      area: "archive",
      description: "Archive repo",
      name: "2024",
      url: "git@github.com:acme/archive-2024.git",
    });
  });

  test("rejects duplicate and overlapping repo target paths", () => {
    const dupPath = homeRepoConfigSchema.safeParse({
      repos: {
        app1: { path: "shared", url: "https://example.com/a.git" },
        app2: { path: "shared", url: "https://example.com/b.git" },
      },
    });

    expect(dupPath.success).toBe(false);

    const normalizedDup = homeRepoConfigSchema.safeParse({
      repos: {
        api: "https://example.com/a.git",
        "api-alias": {
          path: "team/../api",
          url: "https://example.com/b.git",
        },
      },
    });

    expect(normalizedDup.success).toBe(false);

    const nestedParentChild = homeRepoConfigSchema.safeParse({
      repos: {
        api: "https://example.com/a.git",
        "api-sub": { path: "api/sub", url: "https://example.com/b.git" },
      },
    });

    expect(nestedParentChild.success).toBe(false);

    const nestedChildParent = homeRepoConfigSchema.safeParse({
      repos: {
        "api-sub": { path: "api/sub", url: "https://example.com/a.git" },
        api: "https://example.com/b.git",
      },
    });

    expect(nestedChildParent.success).toBe(false);

    const siblingPrefix = homeRepoConfigSchema.safeParse({
      repos: {
        api: "https://example.com/a.git",
        "api-v2": "https://example.com/b.git",
      },
    });

    expect(siblingPrefix.success).toBe(true);
  });

  test("rejects unsafe reposDir or repo branch", () => {
    const unsafe = homeRepoConfigSchema.safeParse({
      reposDir: "../outside",
    });

    expect(unsafe.success).toBe(false);

    const unsafeBranch = homeRepoConfigSchema.safeParse({
      repos: {
        app: {
          branch: "--upload-pack=evil",
          url: "https://example.com/a.git",
        },
      },
    });

    expect(unsafeBranch.success).toBe(false);
  });

  test("rejects unknown keys via strict schema and guides legacy format migration", () => {
    const unknownRoot = homeRepoConfigSchema.safeParse({
      unknownKey: true,
    });

    expect(unknownRoot.success).toBe(false);

    const removedTags = homeRepoConfigSchema.safeParse({
      repos: {
        app: {
          tags: ["web"],
          url: "https://example.com/a.git",
        },
      },
    });

    expect(removedTags.success).toBe(false);

    const legacyYaml = [
      "version: 1",
      "settings:",
      "  reposDir: repos",
      "agentFiles:",
      "  primary: AGENTS.md",
      "areas:",
      "  billing:",
      "    description: Billing",
      "skills:",
      "  source: skills",
      "repos:",
      "  - name: app",
      "    url: https://example.com/a.git",
      "    hint: Read docs",
      "",
    ].join("\n");

    let legacyErr = "";

    try {
      parseConfigYaml(legacyYaml);
    } catch (error) {
      legacyErr = error instanceof Error ? error.message : String(error);
    }

    expect(legacyErr).toContain("Unsupported legacy home-repo.yaml format");
    expect(legacyErr).toContain('"settings"');
    expect(legacyErr).toContain('"agentFiles"');
    expect(legacyErr).toContain('"areas"');
    expect(legacyErr).toContain('Convert "repos" from a list to a map');
    expect(legacyErr).toContain('Remove repo "hint"');

    let protoErr = "";

    try {
      parseConfigYaml("repos:\n  __proto__: https://example.com/a.git\n");
    } catch (error) {
      protoErr = error instanceof Error ? error.message : String(error);
    }

    expect(protoErr).toContain("Reserved repository name");
  });

  test("appendRepoToConfigFile and removeRepoFromConfigFile preserve YAML comments, key order, and shorthand", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "home-repo-yaml-"));

    try {
      const initialYaml = [
        "# Top-level comment",
        "# Keep custom reposDir comment",
        "reposDir: repos",
        "repos: {}",
        "",
      ].join("\n");

      const configPath = path.join(tmpDir, "home-repo.yaml");
      await writeFile(configPath, initialYaml, "utf-8");

      await appendRepoToConfigFile(tmpDir, {
        name: "simple",
        url: "https://example.com/simple.git",
      });

      await appendRepoToConfigFile(tmpDir, {
        description: "Demo app",
        name: "demo",
        url: "https://example.com/demo.git",
      });

      const afterAdd = await readFile(configPath, "utf-8");
      expect(afterAdd).toContain("# Top-level comment");
      expect(afterAdd).toContain("# Keep custom reposDir comment");
      expect(afterAdd).toContain("simple: https://example.com/simple.git");
      expect(afterAdd).toContain(
        "demo:\n    url: https://example.com/demo.git"
      );
      expect(afterAdd.indexOf("reposDir: repos")).toBeLessThan(
        afterAdd.indexOf("repos:")
      );

      await removeRepoFromConfigFile(tmpDir, "demo");
      await removeRepoFromConfigFile(tmpDir, "simple");

      const afterRemove = await readFile(configPath, "utf-8");
      expect(afterRemove).toContain("# Top-level comment");
      expect(afterRemove).toContain("# Keep custom reposDir comment");
      expect(afterRemove).not.toContain("https://example.com/demo.git");
      expect(afterRemove).toContain("repos: {}");
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("generateConfigJsonSchema emits draft 2020-12 JSON Schema with only the 4 top-level properties", () => {
    const schema = generateConfigJsonSchema();
    expect(schema.$schema).toContain("2020-12");
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties ?? {}).toSorted()).toEqual([
      "claude",
      "repos",
      "reposDir",
      "skills",
    ]);
  });

  test("rejects case-colliding repo paths, case-colliding areas, and invalid skills.targets", () => {
    expect(() =>
      parseConfig({
        repos: {
          App: "https://example.com/a.git",
          app: "https://example.com/b.git",
        },
      })
    ).toThrow("Duplicate repository target path");

    expect(() =>
      parseConfig({
        repos: {
          a: { area: "Backend", url: "https://example.com/a.git" },
          b: { area: "backend", url: "https://example.com/b.git" },
        },
      })
    ).toThrow("Case-colliding area name");

    expect(() =>
      parseConfig({
        repos: {
          a: { area: "Other", url: "https://example.com/a.git" },
          b: "https://example.com/b.git",
        },
      })
    ).toThrow('implicit default area "other"');

    expect(() =>
      parseConfig({
        skills: {
          mode: "symlink",
          targets: [".claude/skills", "./.claude/skills"],
        },
      })
    ).toThrow("Duplicate or overlapping skills target");

    expect(() =>
      parseConfig({
        skills: { mode: "symlink", targets: ["skills"] },
      })
    ).toThrow("overlaps canonical skills source");

    expect(() =>
      parseConfig({
        reposDir: "repos",
        skills: { mode: "symlink", targets: ["repos/skills"] },
      })
    ).toThrow("overlaps reposDir");
  });

  test("validateCandidateRepoAddition and appendReposToConfigFile reject duplicates and corrupt repos nodes", async () => {
    const base = parseConfig({
      repos: { existing: "https://example.com/existing.git" },
    });

    expect(() =>
      validateCandidateRepoAddition(base, {
        name: "existing",
        url: "https://example.com/other.git",
      })
    ).toThrow('Repository "existing" already exists');

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "home-repo-cfg-err-"));

    try {
      const configPath = path.join(tmpDir, "home-repo.yaml");
      await writeFile(configPath, 'repos: "corrupt"\n', "utf-8");

      let corruptErr = "";

      try {
        await appendReposToConfigFile(tmpDir, [
          { name: "app", url: "https://example.com/app.git" },
        ]);
      } catch (error) {
        corruptErr = error instanceof Error ? error.message : String(error);
      }

      expect(corruptErr).toContain("Expected a YAML mapping");

      await writeFile(configPath, "repos: {}\n", "utf-8");
      let dupBatchErr = "";

      try {
        await appendReposToConfigFile(tmpDir, [
          { name: "dup", url: "https://example.com/a.git" },
          { name: "dup", url: "https://example.com/b.git" },
        ]);
      } catch (error) {
        dupBatchErr = error instanceof Error ? error.message : String(error);
      }

      expect(dupBatchErr).toContain('Duplicate repository "dup"');
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });
});
