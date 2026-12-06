# Changelog

## [0.5.0](https://github.com/dkimura/home-repo-cli/compare/v0.4.0...v0.5.0) (2026-12-06)


### Features

* **cli:** add global -C/--cwd, unify command helpers, harden mutation ordering, and improve diagnostics ([#31](https://github.com/dkimura/home-repo-cli/issues/31)) ([a7a1490](https://github.com/dkimura/home-repo-cli/commit/a7a14909d2cfa095c2ce73d629fee440f73661fe))


### Bug Fixes

* **core:** harden git, path, marker, docs, and config boundary safety ([#29](https://github.com/dkimura/home-repo-cli/issues/29)) ([2c2ae98](https://github.com/dkimura/home-repo-cli/commit/2c2ae98f656f17a99eb7f55ae12d31e645a3622d))
* **skills:** support mode migration, streaming hashes, cycle checks, and error propagation ([#30](https://github.com/dkimura/home-repo-cli/issues/30)) ([81ba5f0](https://github.com/dkimura/home-repo-cli/commit/81ba5f036303d564f1d464149bf69b4870de0737))

## [0.4.0](https://github.com/dkimura/home-repo-cli/compare/v0.3.1...v0.4.0) (2026-12-06)


### ⚠ BREAKING CHANGES

* home-repo.yaml now uses a simplified 4-key schema with `repos` as a name-keyed map instead of an array, flat `claude` and `reposDir` keys, and fixed conventions for removed settings.

### Features

* harden safety/sync reliability and simplify home-repo.yaml schema ([#26](https://github.com/dkimura/home-repo-cli/issues/26)) ([44ddc9f](https://github.com/dkimura/home-repo-cli/commit/44ddc9f75567e48b041e8f99decf635240f4f307))

## [0.3.1](https://github.com/dkimura/home-repo-cli/compare/v0.3.0...v0.3.1) (2026-12-06)


### Bug Fixes

* **deps:** update dependency commander to v15 ([#22](https://github.com/dkimura/home-repo-cli/issues/22)) ([6766297](https://github.com/dkimura/home-repo-cli/commit/67662975c9d93adf961f696f135069157be71b4a))
* **deps:** update dependency zod to v4 ([#23](https://github.com/dkimura/home-repo-cli/issues/23)) ([ad544a2](https://github.com/dkimura/home-repo-cli/commit/ad544a2996ffba3019f40080ddbdb6490467ae65))

## [0.3.0](https://github.com/dkimura/home-repo-cli/compare/v0.2.0...v0.3.0) (2026-12-05)


### Features

* **skills:** add home-repo skills import migration command ([#11](https://github.com/dkimura/home-repo-cli/issues/11)) ([16f510c](https://github.com/dkimura/home-repo-cli/commit/16f510c77353b409d2f37d848e0e855ab15ed92b))

## [0.2.0](https://github.com/dkimura/home-repo-cli/compare/v0.1.3...v0.2.0) (2026-12-05)


### Features

* **skills:** add home-repo Agent Skill and README installation guide ([#9](https://github.com/dkimura/home-repo-cli/issues/9)) ([2926bbd](https://github.com/dkimura/home-repo-cli/commit/2926bbd2c7e06c98f461feb342755928fdedca5c))

## [0.1.3](https://github.com/dkimura/home-repo-cli/compare/v0.1.2...v0.1.3) (2026-12-05)


### Bug Fixes

* **release:** normalize bin paths and build dist before npm publish ([#7](https://github.com/dkimura/home-repo-cli/issues/7)) ([10ae05d](https://github.com/dkimura/home-repo-cli/commit/10ae05d920456c0774c4d0d16870661d2c583058))

## [0.1.2](https://github.com/dkimura/home-repo-cli/compare/v0.1.1...v0.1.2) (2026-12-05)


### Bug Fixes

* **release:** ignore CHANGELOG.md in oxfmt and remove setup-node registry-url for OIDC publish ([#5](https://github.com/dkimura/home-repo-cli/issues/5)) ([047b1e8](https://github.com/dkimura/home-repo-cli/commit/047b1e8b26c5946d7309c49b7550862a13ed598d))

## [0.1.1](https://github.com/dkimura/home-repo-cli/compare/v0.1.0...v0.1.1) (2026-12-05)


### Bug Fixes

* **cli:** format add validation errors and clean up docs/unused saveConfig ([#3](https://github.com/dkimura/home-repo-cli/issues/3)) ([130ceb2](https://github.com/dkimura/home-repo-cli/commit/130ceb2c91d87e65a34f90e03012a63f63ffebfa))
