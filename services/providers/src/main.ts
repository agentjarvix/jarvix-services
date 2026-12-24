import { runCopyProviders } from "./application/configurations/providers-commands.ts";

/** One program, one command per kind of work: each runs as a process of its own with the same code. */
const command = process.argv[2];

if (command === "copy-providers")
{
  process.stdout.write(`${JSON.stringify(await runCopyProviders())}\n`);
}
else
{
  throw new Error(`Unknown command ${String(command)}; known commands: copy-providers`);
}
