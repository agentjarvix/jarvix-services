import type { PassageToSave } from "../../domain/repositories/i-knowledge-repository.ts";
import { pdfBlocksOf } from "../pdf/pdf-markdown.ts";
import { passagesOf, passageTextLimit, piecesOf } from "../web/page-passages.ts";
import { unescaped } from "./office-file.ts";

/** A sheet as Docling read it. */
export interface SheetText
{
  readonly name: string;
  readonly markdown: string;
}

/** A table in pieces that each begin with its first row, so that a price far from the top still says what it is. */
function tablePieces(table: string, room: number): readonly string[]
{
  const [header = "", ...rows] = table.split("\n");
  if (rows.length === 0 || header.length > room / 2) return [table];
  return piecesOf(rows, room - header.length - 1).map((piece) => `${header}\n${piece}`);
}

/** The passages of a spreadsheet: each sheet is a heading, so that the same table of two branches is told apart. */
export function sheetPassages(sheets: readonly SheetText[]): readonly PassageToSave[]
{
  return passagesOf(sheets.map(({ markdown, name }) => ({
    level: 1,
    heading: name,
    paragraphs: pdfBlocksOf(markdown).flatMap(({ text }) =>
      tablePieces(unescaped(text), passageTextLimit - name.length - 1)
    ),
  })));
}
