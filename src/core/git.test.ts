import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { cloneRepo, getOriginUrl, pullFastForward, runGit } from "./git.ts";

describe("git core boundary safety", () => {
  test("ignores inherited GIT_DIR when targeting a child repository", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "home-repo-git-env-"));
    const prevGitDir = process.env.GIT_DIR;

    try {
      const parentRepo = path.join(sandbox, "parent");
      const childRepo = path.join(sandbox, "child");

      await mkdir(parentRepo, { recursive: true });
      await mkdir(childRepo, { recursive: true });
      await runGit(["init"], parentRepo);
      await runGit(
        ["remote", "add", "origin", "https://example.com/parent.git"],
        parentRepo
      );

      await runGit(["init"], childRepo);
      await runGit(
        ["remote", "add", "origin", "https://example.com/child.git"],
        childRepo
      );

      process.env.GIT_DIR = path.join(parentRepo, ".git");
      const origin = await getOriginUrl(childRepo);

      expect(origin).toBe("https://example.com/child.git");
    } finally {
      if (prevGitDir === undefined) {
        Reflect.deleteProperty(process.env, "GIT_DIR");
      } else {
        process.env.GIT_DIR = prevGitDir;
      }

      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("redacts embedded credentials in failed git clone errors", async () => {
    const sandbox = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-git-redact-")
    );

    try {
      const target = path.join(sandbox, "clone");
      let message = "";

      try {
        await cloneRepo(
          "https://x-access-token:super-secret-token@127.0.0.1:1/org/private.git",
          target
        );
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }

      expect(message).toContain("https://127.0.0.1:1/org/private.git");
      expect(message).not.toContain("super-secret-token");
      expect(message).not.toContain("x-access-token");

      let malformedMessage = "";

      try {
        await cloneRepo(
          "https://user:secret-pass@host:badport/org/private.git?tok=abc",
          target
        );
      } catch (error) {
        malformedMessage =
          error instanceof Error ? error.message : String(error);
      }

      expect(malformedMessage).not.toContain("secret-pass");
      expect(malformedMessage).not.toContain("tok=abc");
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("pullFastForward returns failed when repository does not exist", async () => {
    const sandbox = await mkdtemp(
      path.join(os.tmpdir(), "home-repo-git-missing-")
    );

    try {
      const missingDir = path.join(sandbox, "does-not-exist");
      const result = await pullFastForward(missingDir);

      expect(result.status).toBe("failed");

      const nonGitDir = path.join(sandbox, "plain-dir");
      await mkdir(nonGitDir, { recursive: true });
      await writeFile(path.join(nonGitDir, "hello.txt"), "hi\n", "utf-8");

      const nonGitResult = await pullFastForward(nonGitDir);
      expect(nonGitResult.status).toBe("failed");
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });
});
