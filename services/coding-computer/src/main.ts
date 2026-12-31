import { runComputerCommand } from "./application/configurations/computer-command.ts";

/** One program, one work: it ends when the work does. */
await runComputerCommand(process.argv[2] ?? "/tmp");
