import { runCopyRegions, runLoad, runServe } from "./application/configurations/cities-commands.ts";

/** One program, one command per kind of work: each runs as a process of its own with the same code. */
const command = process.argv[2];

if (command === "copy-regions")
{
  process.stdout.write(`${JSON.stringify(await runCopyRegions())}\n`);
}
else if (command === "load")
{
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
  throw new Error(`Unknown command ${String(command)}; known commands: copy-regions, load, serve`);
}
