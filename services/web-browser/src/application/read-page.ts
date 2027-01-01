import type { PageFailure, PageReadResult, ReadLimits } from "../domain/page-reading.ts";

const readLimits: ReadLimits = { timeoutMs: 20_000, maxBytes: 1_048_576, maxRedirects: 3 };

/** One line for each page that was read, without its address or its content. */
export interface ReadLogLine
{
  readonly caller: string;
  readonly outcome: "READ" | PageFailure;
  readonly milliseconds: number;
}

export interface ReadPageDependencies
{
  readonly read: (address: string, limits: ReadLimits) => Promise<PageReadResult>;
  readonly log: (line: ReadLogLine) => void;
  readonly now: () => number;
}

/** Reads a public page with no browser, so it takes no place in the line and no time of the machine is counted. */
export async function readPage(
  { read, log, now }: ReadPageDependencies,
  caller: string,
  address: string,
): Promise<PageReadResult>
{
  const started = now();
  const result = await read(address, readLimits);
  log({ caller, outcome: result.failure ?? "READ", milliseconds: now() - started });
  return result;
}
