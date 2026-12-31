import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { FileInFolder, IFolder } from "../../domain/repositories/work/i-folder.ts";

const leftOut = new Set(["node_modules", ".venv", "venv", "__pycache__", ".cache", ".git"]);

export class DiskFolder implements IFolder
{
  public constructor(private readonly root: string)
  {}

  public async read(file: string): Promise<Buffer<ArrayBuffer>>
  {
    return Buffer.from(await readFile(path.join(this.root, file)));
  }

  public async write(file: string, bytes: Uint8Array): Promise<void>
  {
    const target = path.join(this.root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes);
  }

  public list(): Promise<readonly FileInFolder[]>
  {
    return this.filesOf("");
  }

  private async filesOf(folder: string): Promise<readonly FileInFolder[]>
  {
    const entries = await readdir(path.join(this.root, folder), { withFileTypes: true }).catch(() => []);
    const files = await Promise.all(entries.map(async (entry): Promise<readonly FileInFolder[]> =>
    {
      const name = folder === "" ? entry.name : `${folder}/${entry.name}`;
      if (entry.isDirectory()) return leftOut.has(entry.name) ? [] : this.filesOf(name);
      if (!entry.isFile()) return [];
      const { mtimeMs, size } = await stat(path.join(this.root, name));
      return [{ path: name, bytes: size, version: `${String(size)}:${String(mtimeMs)}` }];
    }));
    return files.flat();
  }
}
