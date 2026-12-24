import { runCopyProviders, runLoad, runServe } from "./application/configurations/providers-commands.ts";

/** One program, one command per kind of work: each runs as a process of its own with the same code. */
const command = process.argv[2];

if (command === "copy-providers")
{
  process.stdout.write(`${JSON.stringify(await runCopyProviders())}\n`);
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
  throw new Error(`Unknown command ${String(command)}; known commands: copy-providers, load, serve`);
}
