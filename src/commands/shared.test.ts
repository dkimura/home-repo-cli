import { describe, expect, test } from "bun:test";
import path from "node:path";

import { parseConfig } from "../core/config.ts";
import { resolveGitSourceUrl } from "../utils/paths.ts";
import {
  filterReposByArea,
  parsePositiveIntOption,
  validateOptionalAreaOption,
} from "./shared.ts";

describe("shared command helpers", () => {
  test("parsePositiveIntOption accepts strictly positive integers within bounds and rejects malformed values", () => {
    const parseUnbounded = parsePositiveIntOption("--max-depth");
    const parseCapped = parsePositiveIntOption("--concurrency", 32);

    expect(parseUnbounded("1")).toBe(1);
    expect(parseUnbounded(" 12 ")).toBe(12);
    expect(parseCapped("32")).toBe(32);

    for (const invalid of [
      "",
      "0",
      "-1",
      "1.5",
      "2abc",
      "Infinity",
      "NaN",
      "1e2",
    ]) {
      expect(() => parseUnbounded(invalid)).toThrow(
        "--max-depth must be a positive integer"
      );
    }

    expect(() => parseCapped("0")).toThrow(
      "--concurrency must be an integer between 1 and 32"
    );
    expect(() => parseCapped("33")).toThrow(
      "--concurrency must be an integer between 1 and 32"
    );
  });

  test("validateOptionalAreaOption validates format and case collisions against existing config", () => {
    const config = parseConfig({
      repos: {
        a: { area: "Core", url: "https://example.com/a.git" },
        b: "https://example.com/b.git",
      },
    });

    expect(validateOptionalAreaOption(config)).toBeNull();
    expect(validateOptionalAreaOption(config, "")).toBeNull();
    expect(validateOptionalAreaOption(config, "Core")).toBe("Core");
    expect(validateOptionalAreaOption(config, "backend")).toBe("backend");

    expect(() => validateOptionalAreaOption(config, "bad/area")).toThrow(
      'Invalid --area "bad/area"'
    );
    expect(() => validateOptionalAreaOption(config, "core")).toThrow(
      'conflicts in case with existing area "Core"'
    );
    expect(() => validateOptionalAreaOption(config, "Other")).toThrow(
      'conflicts in case with implicit default area "other"'
    );
  });

  test("filterReposByArea returns matching repos and throws on unknown areas", () => {
    const config = parseConfig({
      repos: {
        a: { area: "core", url: "https://example.com/a.git" },
        b: { area: "web", url: "https://example.com/b.git" },
      },
    });

    expect(filterReposByArea(config).map((r) => r.name)).toEqual(["a", "b"]);
    expect(filterReposByArea(config, ["web"]).map((r) => r.name)).toEqual([
      "b",
    ]);
    expect(() => filterReposByArea(config, ["missing"])).toThrow(
      "Unknown area(s): missing"
    );
  });

  test("resolveGitSourceUrl preserves remote URLs and SCP/insteadOf aliases while resolving relative local paths", () => {
    const base = path.resolve("/workspace/home");

    expect(resolveGitSourceUrl("work_git:org/api.git", base)).toBe(
      "work_git:org/api.git"
    );
    expect(resolveGitSourceUrl("shortcut:", base)).toBe("shortcut:");
    expect(resolveGitSourceUrl("gh:org/repo", base)).toBe("gh:org/repo");
    expect(resolveGitSourceUrl("git@github.com:org/repo.git", base)).toBe(
      "git@github.com:org/repo.git"
    );
    expect(resolveGitSourceUrl("https://example.com/org/repo.git", base)).toBe(
      "https://example.com/org/repo.git"
    );
    expect(resolveGitSourceUrl("./local.git", base)).toBe(
      path.resolve(base, "./local.git")
    );
    expect(resolveGitSourceUrl("../remote.git", base)).toBe(
      path.resolve(base, "../remote.git")
    );
  });
});
