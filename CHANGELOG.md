# Changelog

## [0.2.0](https://github.com/dkimura/home-repo-cli/compare/v0.1.0...v0.2.0) (2026-12-05)


### Features

* **cli:** add --json output to sync, docs generate, and skills commands ([db3d971](https://github.com/dkimura/home-repo-cli/commit/db3d971b94e342711ac27035c2b1c4554b42dcb2))
* **cli:** add adopt and import commands for existing repositories ([db25d72](https://github.com/dkimura/home-repo-cli/commit/db25d72f5b92d2afae25a47db1b6bc05d0d29191))
* **cli:** add CLAUDE.md symlink mode and repeatable --area filtering ([49a3ac0](https://github.com/dkimura/home-repo-cli/commit/49a3ac077a102e26852a032cecc716864f59f718))
* **cli:** add JSON Schema generation (schema command) and update docs ([6e12115](https://github.com/dkimura/home-repo-cli/commit/6e12115d623ade599634f40d1daf3e2614af40ac))
* **cli:** add preflight command for pre-work repo and docs checks ([27760f3](https://github.com/dkimura/home-repo-cli/commit/27760f31591e981f99eb410d40fc92ddc71e1170))
* **cli:** implement home-repo commands and entrypoint ([1583a13](https://github.com/dkimura/home-repo-cli/commit/1583a13a8f3086e871a87b30e025e20eceb321e3))
* **core:** add config, git, gitignore, docs, and path utilities ([cef5630](https://github.com/dkimura/home-repo-cli/commit/cef5630f89fa27f04aa20f185490fcbbe6c5052e))
* **skills:** add shared SKILL.md discovery, validation, and sync ([9f0f1b1](https://github.com/dkimura/home-repo-cli/commit/9f0f1b18e79d15ec08db3491e5bf1a7546118b79))


### Bug Fixes

* harden config schema, YAML editing, add/remove safety, and doctor checks ([07b102e](https://github.com/dkimura/home-repo-cli/commit/07b102e529739066f95007d68b05b710454a063c))
* normalize symlinked paths in import self-exclusion and harden remove/CLAUDE.md checks ([5a764f5](https://github.com/dkimura/home-repo-cli/commit/5a764f5bcb6db1422f8f2dfc6a9e6e9489697472))
* resolve QA High issues (CLAUDE.md symlink, markers, remove guard, git isolation) ([a7fba35](https://github.com/dkimura/home-repo-cli/commit/a7fba35a129bf19eabcae54e0dee27ac769f075d))
* resolve QA schema io:input, YAML block style, import edge cases, area validation, and CI ([4f9c901](https://github.com/dkimura/home-repo-cli/commit/4f9c901518a2f254d4501b800d90091f3fe4c6a5))
