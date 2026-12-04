#!/usr/bin/env node
import { createProgram } from "./cli.ts";

const main = async () => {
  const program = createProgram();

  try {
    await program.parseAsync(process.argv);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Error: ${message}`);
    process.exitCode = 1;
  }
};

await main();
