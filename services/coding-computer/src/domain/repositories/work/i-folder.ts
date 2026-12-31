export interface FileInFolder
{
  /** From the folder, with `/` between the names. */
  readonly path: string;
  readonly bytes: number;
  /** Changes whenever the file does. */
  readonly version: string;
}

/** A folder of the computer. */
export interface IFolder
{
  read(path: string): Promise<Buffer<ArrayBuffer>>;
  write(path: string, bytes: Uint8Array): Promise<void>;
  /** Every file in it. A link is not followed, and what is installed or made again by itself is left out. */
  list(): Promise<readonly FileInFolder[]>;
}
