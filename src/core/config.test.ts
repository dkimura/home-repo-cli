import { describe, expect, test } from "bun:test";

import {
  inferRepoNameFromUrl,
  isSafeRelativePath,
  resolveSafePath,
} from "../utils/paths.ts";
import { homeRepoConfigSchema } from "./config.ts";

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
});
