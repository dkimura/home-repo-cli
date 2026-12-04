import { defineConfig } from "oxlint";
import antiSlop from "ultracite/oxlint/anti-slop";
import core from "ultracite/oxlint/core";
import gdp from "ultracite/oxlint/gdp";
import jsPlugins from "ultracite/oxlint/js-plugins";
import landmines from "ultracite/oxlint/landmines";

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
