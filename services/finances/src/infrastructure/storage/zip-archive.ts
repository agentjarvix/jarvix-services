import { crc32 } from "node:zlib";

/** A file to put in an archive. */
export interface ArchiveEntry
{
  readonly path: string;
  readonly bytes: Uint8Array;
}

/** The DOS date and time of 1980-01-01, which an archive without dates says. */
const dosTime = 0;
const dosDate = (1 << 5) | 1;

function localHeader(name: Buffer, entry: ArchiveEntry): Buffer
{
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(0x0800, 6); // names are UTF-8
  header.writeUInt16LE(0, 8); // stored: receipts and spreadsheets are already compressed
  header.writeUInt16LE(dosTime, 10);
  header.writeUInt16LE(dosDate, 12);
  header.writeUInt32LE(crc32(entry.bytes), 14);
  header.writeUInt32LE(entry.bytes.length, 18);
  header.writeUInt32LE(entry.bytes.length, 22);
  header.writeUInt16LE(name.length, 26);
  header.writeUInt16LE(0, 28);
  return header;
}

function centralHeader(name: Buffer, entry: ArchiveEntry, offset: number): Buffer
{
  const header = Buffer.alloc(46);
  header.writeUInt32LE(0x02014b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(20, 6);
  header.writeUInt16LE(0x0800, 8);
  header.writeUInt16LE(0, 10);
  header.writeUInt16LE(dosTime, 12);
  header.writeUInt16LE(dosDate, 14);
  header.writeUInt32LE(crc32(entry.bytes), 16);
  header.writeUInt32LE(entry.bytes.length, 20);
  header.writeUInt32LE(entry.bytes.length, 24);
  header.writeUInt16LE(name.length, 28);
  header.writeUInt32LE(offset, 42);
  return header;
}

/** One ZIP file of the entries, in memory and without compression. */
export function zipArchive(entries: readonly ArchiveEntry[]): Uint8Array
{
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries)
  {
    const name = Buffer.from(entry.path, "utf8");
    const local = [localHeader(name, entry), name, Buffer.from(entry.bytes)];
    central.push(centralHeader(name, entry, offset), name);
    parts.push(...local);
    offset += local.reduce((total, part) => total + part.length, 0);
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}
