import { describe, expect, it } from "vitest";
import {
  expandedLimitBytes,
  officeFileOf,
  spreadsheetContentType,
  wordContentType,
} from "../src/infrastructure/office/office-file.ts";
import { spreadsheetOf, wordOf, zipOf } from "./support/zip.ts";

describe("What an Office file is", () =>
{
  it("knows a Word file, also by the name that the web version of Word gives its text", () =>
  {
    expect(officeFileOf(wordOf("Olá"))).toEqual({
      contentType: wordContentType,
      sheets: null,
      tooLarge: false,
    });
    expect(officeFileOf(zipOf({ "word/document2.xml": "<document/>" }))).toEqual({
      contentType: wordContentType,
      sheets: null,
      tooLarge: false,
    });
  });

  it("gives the sheets of a spreadsheet by name and place, without the hidden ones", () =>
  {
    const file = spreadsheetOf(
      "<sheet name=\"Centro &amp; Sul\" sheetId=\"1\"/>",
      "<sheet name=\"Custos\" sheetId=\"2\" state=\"hidden\"/>",
      "<sheet name=\"Margem\" sheetId=\"3\" state=\"veryHidden\"/>",
      "<x:sheet sheetId='4' name='Pre&#231;os' state='visible'/>",
    );
    expect(officeFileOf(file)).toEqual({
      contentType: spreadsheetContentType,
      sheets: [{ name: "Centro & Sul", place: 1 }, { name: "Preços", place: 4 }],
      tooLarge: false,
    });
  });

  it("opens nothing of a file that says it has too much in it, by the size of all its parts or by how many they are", () =>
  {
    const half = expandedLimitBytes / 2;
    const book = { "xl/workbook.xml": "not opened", "xl/worksheets/sheet1.xml": "" };
    const tooLarge = { contentType: spreadsheetContentType, sheets: null, tooLarge: true };
    expect(officeFileOf(zipOf(book, half + 1))).toEqual(tooLarge);
    expect(officeFileOf(zipOf(book, half))).toMatchObject({ sheets: [], tooLarge: false });
    // The size of a part that says that it is over 4 GB.
    expect(officeFileOf(zipOf({ "word/document.xml": "" }, 0xffffffff))).toMatchObject({ tooLarge: true });
    const parts = Object.fromEntries(
      Array.from({ length: 10_000 }, (_, index) => [`part-${String(index)}`, ""]),
    );
    expect(officeFileOf(zipOf({ "xl/workbook.xml": "", ...parts }))).toEqual(tooLarge);
  });

  it("takes no other file for one: another zip, one that only holds a spreadsheet, an old format, and a broken one", () =>
  {
    const spreadsheet = spreadsheetOf("<sheet name=\"Preços\"/>");
    const others = [
      zipOf({ "foto.txt": "xl/workbook.xml word/document.xml" }),
      zipOf({ "anexos/xl/workbook.xml": "<workbook/>" }),
      Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
      Buffer.from("%PDF-1.7"),
      Buffer.alloc(0),
      spreadsheet.subarray(40),
      spreadsheet.subarray(0, -30),
    ];
    expect(others.map(officeFileOf)).toEqual(others.map(() => null));
  });
});
