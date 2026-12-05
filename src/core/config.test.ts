import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  inferRepoNameFromUrl,
  isSafeRelativePath,
  resolveSafePath,
} from "../utils/paths.ts";
import {
  appendRepoToConfigFile,
  generateConfigJsonSchema,
  homeRepoConfigSchema,
  removeRepoFromConfigFile,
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
});

describe("homeRepoConfigSchema", () => {
  test("applies defaults for minimal config", () => {
    const config = homeRepoConfigSchema.parse({});
    expect(config.version).toBe(1);
    expect(config.settings.reposDir).toBe("repos");
    expect(config.settings.areasDir).toBe("docs/areas");
    expect(config.settings.progressiveDisclosureThreshold).toBe(20);
    expect(config.agentFiles.primary).toBe("AGENTS.md");
    expect(config.agentFiles.claude).toEqual({
      enabled: true,
      mode: "pointer",
    });
  });

  test("rejects duplicate repo names and paths", () => {
    const dupName = homeRepoConfigSchema.safeParse({
      repos: [
        { name: "app", url: "https://example.com/a.git" },
        { name: "app", url: "https://example.com/b.git" },
      ],
    });

    expect(dupName.success).toBe(false);

    const dupPath = homeRepoConfigSchema.safeParse({
      repos: [
        { name: "app1", path: "shared", url: "https://example.com/a.git" },
        { name: "app2", path: "shared", url: "https://example.com/b.git" },
      ],
    });

    expect(dupPath.success).toBe(false);
  });

  test("rejects unsafe reposDir or repo path", () => {
    const unsafe = homeRepoConfigSchema.safeParse({
      settings: { reposDir: "../outside" },
    });

    expect(unsafe.success).toBe(false);

    const unsafeBranch = homeRepoConfigSchema.safeParse({
      repos: [
        {
          branch: "--upload-pack=evil",
          name: "app",
          url: "https://example.com/a.git",
        },
      ],
    });

    expect(unsafeBranch.success).toBe(false);
  });

  test("rejects unknown keys via strict schema (including typos and removed tags)", () => {
    const typoSetting = homeRepoConfigSchema.safeParse({
      settings: { reposdir: "src" },
    });

    expect(typoSetting.success).toBe(false);

    const unknownRoot = homeRepoConfigSchema.safeParse({
      unknownKey: true,
    });

    expect(unknownRoot.success).toBe(false);

    const removedTags = homeRepoConfigSchema.safeParse({
      repos: [
        {
          name: "app",
          tags: ["web"],
          url: "https://example.com/a.git",
        },
      ],
    });

    expect(removedTags.success).toBe(false);
  });

  test("appendRepoToConfigFile and removeRepoFromConfigFile preserve YAML comments and key order", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "home-repo-yaml-"));

    try {
      const initialYaml = [
        "# Top-level comment",
        "version: 1",
        "settings:",
        "  # Keep custom reposDir comment",
        "  reposDir: repos",
        "repos: []",
        "",
      ].join("\n");

      const configPath = path.join(tmpDir, "home-repo.yaml");
      await writeFile(configPath, initialYaml, "utf-8");

      await appendRepoToConfigFile(tmpDir, {
        description: "Demo app",
        name: "demo",
        url: "https://example.com/demo.git",
      });

      const afterAdd = await readFile(configPath, "utf-8");
      expect(afterAdd).toContain("# Top-level comment");
      expect(afterAdd).toContain("# Keep custom reposDir comment");
      expect(afterAdd.indexOf("version: 1")).toBeLessThan(
        afterAdd.indexOf("repos:")
      );
      expect(afterAdd).not.toContain("progressiveDisclosureThreshold");

      await removeRepoFromConfigFile(tmpDir, "demo");

      const afterRemove = await readFile(configPath, "utf-8");
      expect(afterRemove).toContain("# Top-level comment");
      expect(afterRemove).toContain("# Keep custom reposDir comment");
      expect(afterRemove).not.toContain("https://example.com/demo.git");
    } finally {
      await rm(tmpDir, { force: true, recursive: true });
    }
  });

  test("generateConfigJsonSchema emits draft 2020-12 JSON Schema with additionalProperties: false", () => {
    const schema = generateConfigJsonSchema();
    expect(schema.$schema).toContain("2020-12");
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties).toHaveProperty("repos");
    expect(schema.properties).toHaveProperty("settings");
  });
});
