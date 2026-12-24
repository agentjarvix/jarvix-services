import { runCopyReminders, runServe, runSweep } from "./application/configurations/reminders-commands.ts";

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
else if (command === "copy-reminders")
{
  const option = process.argv[3];
  if (option !== undefined && option !== "--dry-run")
  {
    throw new Error(`Unknown option ${option}; known: --dry-run`);
  }
  process.stdout.write(`${JSON.stringify(await runCopyReminders(option === "--dry-run"))}\n`);
}
else
{
  throw new Error(`Unknown command ${String(command)}; known commands: serve, sweep, copy-reminders`);
}
