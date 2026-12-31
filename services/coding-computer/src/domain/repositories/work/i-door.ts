import type { ComputerEnd, ComputerFolder, ComputerWork } from "../../entities/work/computer-work.ts";

/** The coding service, which is everything that the computer reaches. */
export interface IDoor
{
  /** True when the service answers and nothing else can be reached, which says that the network rule holds. */
  isAlone(): Promise<boolean>;
  start(): Promise<ComputerWork>;
  /** True to go on, and false to stop and give back what was done. */
  alive(): Promise<boolean>;
  read(folder: ComputerFolder, path: string): Promise<Uint8Array>;
  /** False when the service has no room for the file. */
  write(folder: ComputerFolder, path: string, bytes: Uint8Array<ArrayBuffer>): Promise<boolean>;
  remove(folder: ComputerFolder, path: string): Promise<void>;
  end(end: ComputerEnd): Promise<void>;
}
