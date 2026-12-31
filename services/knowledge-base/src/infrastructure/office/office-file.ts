import { inflateRawSync } from "node:zlib";

export const wordContentType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const spreadsheetContentType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/** A sheet that the person sees in the file, and its place among all of them, counted from 1. */
export interface Sheet
{
  readonly name: string;
  readonly place: number;
}

/** A Word file, or a spreadsheet. */
export interface OfficeFile
{
  readonly contentType: typeof wordContentType | typeof spreadsheetContentType;
  /** Null for a Word file, and for one that is too large. */
  readonly sheets: readonly Sheet[] | null;
  /** It says that it has more in it than is read, so nothing of it was opened and its sheets are not known. */
  readonly tooLarge: boolean;
}

const workbookPath = "xl/workbook.xml";
const wordDocument = /^word\/document\d*\.xml$/u;
/** The list of the sheets is a few kilobytes: a file that says otherwise is not read. */
const workbookLimitBytes = 4 * 1024 * 1024;

/**
 * The most that a file may have in it once it is opened. A file of some kilobytes can have gigabytes, and would bring down
 * the converter that every tenant shares. The converter reads of each part no more than the size that is counted here.
 */
export const expandedLimitBytes = 200 * 1024 * 1024;
const partsLimit = 10_000;

const endSignature = Buffer.from("PK\u0005\u0006", "latin1");
const entrySignature = 0x02014b50;
const stored = 0;

interface ZipEntry
{
  readonly name: string;
  readonly method: number;
  readonly compressedSize: number;
  readonly expandedSize: number;
  readonly headerOffset: number;
}

/** What a zip says that is in it, by the list at its end. */
function entriesOf(file: Buffer): readonly ZipEntry[]
{
  const entries: ZipEntry[] = [];
  const end = file.lastIndexOf(endSignature);
  if (end === -1) return entries;
  const count = file.readUInt16LE(end + 10);
  let at = file.readUInt32LE(end + 16);
  for (let index = 0; index < count && file.readUInt32LE(at) === entrySignature; index += 1)
  {
    const nameLength = file.readUInt16LE(at + 28);
    entries.push({
      name: file.toString("utf8", at + 46, at + 46 + nameLength),
      method: file.readUInt16LE(at + 10),
      compressedSize: file.readUInt32LE(at + 20),
      expandedSize: file.readUInt32LE(at + 24),
      headerOffset: file.readUInt32LE(at + 42),
    });
    at += 46 + nameLength + file.readUInt16LE(at + 30) + file.readUInt16LE(at + 32);
  }
  return entries;
}

function textOf(file: Buffer, { compressedSize, headerOffset, method }: ZipEntry): string
{
  const start = headerOffset + 30 + file.readUInt16LE(headerOffset + 26)
    + file.readUInt16LE(headerOffset + 28);
  const bytes = file.subarray(start, start + compressedSize);
  return (method === stored ? bytes : inflateRawSync(bytes, { maxOutputLength: workbookLimitBytes }))
    .toString(
      "utf8",
    );
}

const namedCharacters: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: "\"",
  apos: "'",
};

/** A text of XML, or of the Markdown that Docling writes, with its characters as a reader sees them. */
export function unescaped(text: string): string
{
  return text.replace(
    /&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(amp|lt|gt|quot|apos));/giu,
    (whole, hex, decimal, name) =>
    {
      if (typeof name === "string") return namedCharacters[name.toLowerCase()] ?? whole;
      const code = typeof hex === "string" ? Number.parseInt(hex, 16) : Number(decimal);
      return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    },
  );
}

/** The value of an attribute of an XML tag, or null. */
function attributeOf(tag: string, name: string): string | null
{
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "u").exec(tag);
  return match === null ? null : unescaped(match[1] ?? match[2] ?? "");
}

/** The sheets of a workbook in their order, without the ones that whoever made it hid. */
function sheetsOf(workbook: string): readonly Sheet[]
{
  return [...workbook.matchAll(/<(?:\w+:)?sheet\s[^>]*>/gu)].flatMap(([tag], index) =>
    (attributeOf(tag, "state") ?? "visible") === "visible"
      ? [{ name: attributeOf(tag, "name") ?? "", place: index + 1 }]
      : []
  );
}

/**
 * What an Office file is, by what is in it: both are a zip, as many other files are. Null for anything else, such as the
 * formats of before 2007 and a file with a password, and for one that is broken.
 */
export function officeFileOf(file: Buffer): OfficeFile | null
{
  try
  {
    const entries = entriesOf(file);
    const tooLarge = entries.length > partsLimit
      || entries.reduce((sum, { expandedSize }) => sum + expandedSize, 0) > expandedLimitBytes;
    const workbook = entries.find(({ name }) => name === workbookPath);
    if (workbook !== undefined)
    {
      const sheets = tooLarge ? null : sheetsOf(textOf(file, workbook));
      return { contentType: spreadsheetContentType, sheets, tooLarge };
    }
    return entries.some(({ name }) => wordDocument.test(name))
      ? { contentType: wordContentType, sheets: null, tooLarge }
      : null;
  }
  catch (error)
  {
    // An offset outside the file, or bytes that do not inflate: it is not a file that can be read.
    if (error instanceof RangeError || (error instanceof Error && "code" in error)) return null;
    throw error;
  }
}
