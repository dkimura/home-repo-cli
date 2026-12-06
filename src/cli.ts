import { Command } from "commander";

import pkg from "../package.json" with { type: "json" };
import { registerAddCommand } from "./commands/add.ts";
import { registerAdoptAndImportCommands } from "./commands/adopt.ts";
import { registerDocsCommand } from "./commands/docs.ts";
import { registerDoctorCommand } from "./commands/doctor.ts";
import { registerInitCommand } from "./commands/init.ts";
import { registerPreflightCommand } from "./commands/preflight.ts";
import { registerRemoveCommand } from "./commands/remove.ts";
import { registerSchemaCommand } from "./commands/schema.ts";
import { registerSkillsCommand } from "./commands/skills.ts";
import { registerStatusCommand } from "./commands/status.ts";
import { registerSyncCommand } from "./commands/sync.ts";

export const createProgram = () => {
  const program = new Command();

  program
    .name("home-repo")
    .description("Declarative CLI for managing a sandbox-friendly Home Repo")
    .version(pkg.version)
    .option("-C, --cwd <dir>", "Run as if started in <dir>");

  registerInitCommand(program);
  registerAddCommand(program);
  registerAdoptAndImportCommands(program);
  registerRemoveCommand(program);
  registerSyncCommand(program);
  registerStatusCommand(program);
  registerPreflightCommand(program);
  registerDocsCommand(program);
  registerSkillsCommand(program);
  registerDoctorCommand(program);
  registerSchemaCommand(program);

  return program;
};
