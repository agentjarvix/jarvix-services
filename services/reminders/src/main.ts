import { runServe, runSweep } from "./application/configurations/reminders-commands.ts";

/** One program, one command per kind of work: each runs as a process of its own with the same code. */
const command = process.argv[2];

const shutdown = new AbortController();
process.once("SIGINT", () => shutdown.abort());
process.once("SIGTERM", () => shutdown.abort());

if (command === "serve")
{
  await runServe(shutdown.signal);
}
else if (command === "sweep")
{
  await runSweep(shutdown.signal);
}
else
{
  throw new Error(`Unknown command ${String(command)}; known commands: serve, sweep`);
}
