/** The Markdown that Docling gives for a PDF, as blocks of text with the page each one is on. */

/** What Docling puts between two pages, so that a block knows which page it came from. */
export const pageBreakMarker = "<!--jarvix-page-break-->";

/** A heading or a paragraph of the document: a list item, a table or a paragraph is one block. */
export interface PdfBlock
{
  /** 1 to 6 for a heading, null for a paragraph. */
  readonly level: number | null;
  readonly text: string;
  /** The page it starts on, counted from 1. */
  readonly page: number;
}

const headingLine = /^(#{1,6})\s+(.+?)\s*#*\s*$/u;
const listBullet = /^(?:[-*+]|\d{1,3}[.)])\s+/u;
const tableLine = /^\s*\|.*\|\s*$/u;
const imagePlaceholder = /^<!--\s*image\s*-->$/iu;

/** Spaces and the invisible marks a PDF leaves in a line, as one clean line. */
function cleanLine(line: string): string
{
  return line.replace(/[\u00ad\u200b\ufeff]/gu, "").replace(/\s+/gu, " ").trim();
}

/**
 * The blocks of the Markdown, in order. A page break only moves the page counter. A list item stays a block of its own,
 * without its bullet, because in a law each article, paragraph and item is one; a table is one block of its lines; an
 * image placeholder says nothing and is dropped.
 */
export function pdfBlocksOf(markdown: string): readonly PdfBlock[]
{
  const blocks: PdfBlock[] = [];
  let page = 1;
  let paragraph: string[] = [];
  let table: string[] = [];
  const closeParagraph = (): void =>
  {
    const text = cleanLine(paragraph.join(" "));
    if (text !== "") blocks.push({ level: null, text, page });
    paragraph = [];
  };
  const closeTable = (): void =>
  {
    if (table.length > 0) blocks.push({ level: null, text: table.join("\n"), page });
    table = [];
  };
  for (const raw of markdown.split("\n"))
  {
    const line = raw.trim();
    if (line === pageBreakMarker)
    {
      closeParagraph();
      closeTable();
      page += 1;
      continue;
    }
    if (tableLine.test(line))
    {
      closeParagraph();
      if (!/^\|[\s:|-]+\|$/u.test(line))
      {
        table.push(cleanLine(line.replace(/\|/gu, " | ")).replace(/^\| | \|$/gu, ""));
      }
      continue;
    }
    closeTable();
    if (line === "" || imagePlaceholder.test(line))
    {
      closeParagraph();
      continue;
    }
    const heading = headingLine.exec(line);
    if (heading !== null)
    {
      closeParagraph();
      const text = cleanLine(heading[2] ?? "");
      if (text !== "") blocks.push({ level: (heading[1] ?? "#").length, text, page });
      continue;
    }
    if (listBullet.test(line))
    {
      closeParagraph();
      paragraph.push(line.replace(listBullet, ""));
      closeParagraph();
      continue;
    }
    paragraph.push(line);
  }
  closeParagraph();
  closeTable();
  return blocks;
}
