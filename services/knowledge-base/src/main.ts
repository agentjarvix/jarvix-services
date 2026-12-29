import { runCheck, runServe } from "./application/configurations/knowledge-commands.ts";

/** One program, one command per kind of work: each runs as a process of its own with the same code. */
const command = process.argv[2];

const shutdown = new AbortController();
process.once("SIGINT", () => shutdown.abort());
process.once("SIGTERM", () => shutdown.abort());

if (command === "serve")
{
  await runServe(shutdown.signal);
}
else if (command === "check")
{
  await runCheck(shutdown.signal);
}
else
{
  throw new Error(`Unknown command ${String(command)}; known commands: serve, check`);
}
