import { defineConfig } from "oxlint";
import antiSlop from "ultracite/oxlint/anti-slop";
import core from "ultracite/oxlint/core";
import gdp from "ultracite/oxlint/gdp";
import jsPlugins from "ultracite/oxlint/js-plugins";

const landmines = defineConfig({
  jsPlugins: [{ name: "landmines", specifier: "@interfere/landmines" }],
  rules: {
    "landmines/colocated-tests": "error",
    "landmines/declared-test-inputs": "off",
    "landmines/max-exports-per-module": "off",
    "landmines/max-file-lines": "off",
    "landmines/max-files-per-directory": "off",
    "landmines/no-clipboard-read-text": "error",
    "landmines/no-cold-import-in-test": "error",
    "landmines/no-cold-start-in-test": "error",
    "landmines/no-comments": ["error", { allow: ["WARNING", "SAFETY"] }],
    "landmines/no-conditional-expect": "error",
    "landmines/no-elapsed-time-bound": "error",
    "landmines/no-explicit-return-types": "error",
    "landmines/no-fixed-sleep": "error",
    "landmines/no-flake-masking": "error",
    "landmines/no-github-scripts": "off",
    "landmines/no-imported-mutation": "error",
    "landmines/no-inline-hex-encoding": "off",
    "landmines/no-parameter-branch": "error",
    "landmines/no-prefix-cluster": "off",
    "landmines/no-project-max-workers": "off",
    "landmines/no-scripts-directory": "off",
    "landmines/no-self-container-query": "error",
    "landmines/no-shared-signal": "error",
    "landmines/no-silent-catch": "error",
    "landmines/no-stale-render-assertion": "error",
    "landmines/no-styling-class-assertion": "error",
    "landmines/no-test-doubles": "error",
    "landmines/no-unsignaled-poll": "error",
    "landmines/package-exports": "error",
    "landmines/package-scripts": "off",
    "landmines/padding-between-statements": "off",
    "landmines/strict-msw": "error",
    "landmines/test-dir-only-cross-functional": "off",
    "landmines/test-file-names": "error",
  },
});

export default defineConfig({
  categories: {
    perf: "error",
  },
  env: {
    ...core.env,
    node: true,
  },
  extends: [core, antiSlop, landmines, jsPlugins, gdp],
  ignorePatterns: core.ignorePatterns,
  plugins: ["node"],
});
