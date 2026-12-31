import { runServe } from "./application/configurations/coding-commands.ts";

/** One program, one command: `serve`. */
const command = process.argv[2];

const shutdown = new AbortController();
process.once("SIGINT", () => shutdown.abort());
process.once("SIGTERM", () => shutdown.abort());

if (command === "serve")
{
  await runServe(shutdown.signal);
}
else
{
  throw new Error(`Unknown command ${String(command)}; known commands: serve`);
}
