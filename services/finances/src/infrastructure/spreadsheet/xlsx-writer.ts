import writeExcelFile, { type Cell, type Row } from "write-excel-file/node";
import type {
  ISpreadsheetWriter,
  Sheet,
  SheetCell,
} from "../../domain/repositories/finance/i-spreadsheet-writer.ts";

const dateFormat = "dd/mm/yyyy";
const numberFormat = "#,##0.00";

function day(date: string): Date
{
  const [year = 1970, month = 1, dayOfMonth = 1] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, dayOfMonth));
}

function cellOf(cell: SheetCell): Cell
{
  switch (cell.kind)
  {
    case "DAY":
      return { value: day(cell.value), type: Date, format: dateFormat };
    case "NUMBER":
      return { value: cell.value, type: Number, format: numberFormat };
    case "TEXT":
      return cell.bold === true ? { value: cell.value, fontWeight: "bold" } : cell.value;
  }
}

/** Writes a sheet as an Excel file made in memory, with `write-excel-file`. */
export class XlsxWriter implements ISpreadsheetWriter
{
  async write(sheet: Sheet): Promise<Uint8Array>
  {
    const rows = sheet.rows.map((row): Row => row.map(cellOf));
    return await writeExcelFile(rows, {
      sheet: sheet.name,
      columns: sheet.columnWidths.map((width) => ({ width })),
    }).toBuffer();
  }
}
