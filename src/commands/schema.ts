import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import type { Command } from "commander";

import { generateConfigJsonSchema } from "../core/config.ts";
import {
  assertExistingDirectory,
  resolveCommandCwd,
  safeRealpath,
} from "./shared.ts";

export interface SchemaOptions {
  out?: string;
  cwd?: string;
}

export const runSchema = async (options: SchemaOptions) => {
  const baseDir =
    options.cwd === undefined
      ? process.cwd()
      : await assertExistingDirectory(options.cwd);

  const schema = generateConfigJsonSchema();
  const formatted = `${JSON.stringify(schema, null, 2)}\n`;

  if (options.out !== undefined && options.out !== "") {
    const physicalBase = await safeRealpath(baseDir);
    const outPath = path.resolve(physicalBase, options.out);
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, formatted, "utf-8");
    console.log(`Wrote JSON Schema to ${outPath}`);
  } else {
    process.stdout.write(formatted);
  }

  return schema;
};

export const registerSchemaCommand = (program: Command) => {
  program
    .command("schema")
    .description(
      "Output JSON Schema for home-repo.yaml (for editor validation and autocomplete)"
    )
    .option("-o, --out <file>", "Write schema to a file instead of stdout")
    .action(async (opts: SchemaOptions, command: Command) => {
      await runSchema({ ...opts, cwd: await resolveCommandCwd(command) });
    });
};
