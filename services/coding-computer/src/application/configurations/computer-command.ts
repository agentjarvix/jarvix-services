import { mkdir } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { CodexSpecialist } from "../../infrastructure/codex/codex-specialist.ts";
import { HttpDoor } from "../../infrastructure/door/http-door.ts";
import { DiskFolder } from "../../infrastructure/files/disk-folder.ts";
import { runComputer } from "../work/run-computer.ts";

function requiredVariable(name: string): string
{
  const value = process.env[name]?.trim();
  if (value === undefined || value === "") throw new Error(`${name} is required`);
  return value;
}

/** Below the service's own limit of 50 MB for one file. */
const fileLimitBytes = 50 * 1024 * 1024;

/** Does the one piece of work of this computer, in `root`, the only folder where it may write. */
export async function runComputerCommand(root: string): Promise<void>
{
  // Only the name of an error: what it says, or the name of a file, may be of the person.
  const logError = (message: string, error: unknown): void =>
  {
    process.stderr.write(error instanceof Error ? `${message}: ${error.name}\n` : `${message}\n`);
  };
  const token = requiredVariable("CODING_WORK_TOKEN");
  const url = requiredVariable("CODING_DOOR_URL").replace(/\/+$/u, "");
  const workFolder = `${root}/work`;
  const homeFolder = `${root}/home`;
  const scratchFolder = `${root}/scratch`;
  for (
    const folder of [`${workFolder}/inputs`, `${workFolder}/outputs`, `${homeFolder}/sessions`, scratchFolder]
  )
  {
    await mkdir(folder, { recursive: true });
  }
  const end = await runComputer({
    door: new HttpDoor({ url, token, closedUrl: requiredVariable("CODING_CLOSED_URL") }),
    specialist: new CodexSpecialist({
      doorUrl: url,
      token,
      workFolder,
      homeFolder,
      scratchFolder,
      path: requiredVariable("PATH"),
      logError,
    }),
    work: new DiskFolder(workFolder),
    threads: new DiskFolder(`${homeFolder}/sessions`),
    fileLimitBytes,
    sleep: (milliseconds, signal) => sleep(milliseconds, undefined, { signal }).catch(() => undefined),
    logError,
  });
  process.stdout.write(`The work ended: ${end.outcome}\n`);
}
