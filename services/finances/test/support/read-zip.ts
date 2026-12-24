import { unzipSync } from "fflate";

/** The files of a ZIP, by path. */
export function readZip(bytes: Uint8Array): ReadonlyMap<string, Uint8Array>
{
  return new Map(Object.entries(unzipSync(bytes)));
}
