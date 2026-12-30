import { runLoad, runServe } from "./application/configurations/cities-commands.ts";

/** One program, one command per kind of work: each runs as a process of its own with the same code. */
const command = process.argv[2];

if (command === "load")
{
  // The load does its work once and ends; a daily job starts it. There is no long-running load to ask for by mistake.
  if (process.argv[3] !== "--once") throw new Error("The load runs once and ends: use `load --once`");
  const shutdown = new AbortController();
  process.once("SIGINT", () => shutdown.abort());
  process.once("SIGTERM", () => shutdown.abort());
  await runLoad(shutdown.signal);
}
else if (command === "serve")
{
  const shutdown = new AbortController();
  process.once("SIGINT", () => shutdown.abort());
  process.once("SIGTERM", () => shutdown.abort());
  await runServe(shutdown.signal);
}
else
{
  throw new Error(`Unknown command ${String(command)}; known commands: load, serve`);
}
