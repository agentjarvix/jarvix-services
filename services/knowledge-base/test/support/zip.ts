import { deflateRawSync } from "node:zlib";

/**
 * A zip with these files, as Office writes them: compressed, and with the list of them at the end. With `saidBytes`, each
 * one says that it has that size once it is opened.
 */
export function zipOf(files: Readonly<Record<string, string>>, saidBytes?: number): Buffer
{
  const parts: Buffer[] = [];
  const list: Buffer[] = [];
  let offset = 0;
  for (const [path, text] of Object.entries(files))
  {
    const name = Buffer.from(path);
    const content = Buffer.from(text);
    const compressed = deflateRawSync(content);
    // From the version to the lengths, the two headers of a file say the same.
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(8, 4);
    common.writeUInt32LE(compressed.length, 14);
    common.writeUInt32LE(saidBytes ?? content.length, 18);
    common.writeUInt16LE(name.length, 22);
    const part = Buffer.concat([Buffer.from("PK\u0003\u0004", "latin1"), common, name, compressed]);
    const place = Buffer.alloc(14);
    place.writeUInt32LE(offset, 10);
    list.push(Buffer.concat([Buffer.from("PK\u0001\u0002\u0014\u0000", "latin1"), common, place, name]));
    parts.push(part);
    offset += part.length;
  }
  const directory = Buffer.concat(list);
  const end = Buffer.alloc(22);
  end.write("PK\u0005\u0006", "latin1");
  end.writeUInt16LE(list.length, 8);
  end.writeUInt16LE(list.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

/** A spreadsheet with these tags for its sheets, and nothing in them. */
export function spreadsheetOf(...sheets: readonly string[]): Buffer
{
  return zipOf({
    "[Content_Types].xml": "<Types/>",
    "xl/workbook.xml": `<workbook><bookViews><workbookView/></bookViews><sheets>${
      sheets.join("")
    }</sheets></workbook>`,
  });
}

/** A Word file that says this. */
export function wordOf(text: string): Buffer
{
  return zipOf({ "[Content_Types].xml": "<Types/>", "word/document.xml": `<document>${text}</document>` });
}
