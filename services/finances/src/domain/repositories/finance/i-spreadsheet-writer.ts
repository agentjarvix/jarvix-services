/** One cell of a sheet: text, a day, or a number with the digits a person reads. */
export type SheetCell = SheetText | SheetDay | SheetNumber;

export interface SheetText
{
  readonly kind: "TEXT";
  readonly value: string;
  readonly bold?: boolean;
}

export interface SheetDay
{
  /** A real date. */
  readonly kind: "DAY";
  /** As YYYY-MM-DD. */
  readonly value: string;
}

export interface SheetNumber
{
  /** A real number, shown with two decimals and the thousands apart. */
  readonly kind: "NUMBER";
  readonly value: number;
}

/** A sheet to write: its name, the width of each column and its rows, the first being the titles. */
export interface Sheet
{
  readonly name: string;
  readonly columnWidths: readonly number[];
  readonly rows: readonly (readonly SheetCell[])[];
}

/** Writes a sheet as an Excel file, in memory. */
export interface ISpreadsheetWriter
{
  write(sheet: Sheet): Promise<Uint8Array>;
}
