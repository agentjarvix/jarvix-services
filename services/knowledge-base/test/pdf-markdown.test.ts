import { describe, expect, it } from "vitest";
import { pageBreakMarker, pdfBlocksOf } from "../src/infrastructure/pdf/pdf-markdown.ts";

describe("The Markdown of a PDF as blocks", () =>
{
  it("keeps a heading, a paragraph and each list item as a block, and counts the pages", () =>
  {
    const blocks = pdfBlocksOf([
      "## Regulamento",
      "Este texto continua",
      "na linha de baixo.",
      "",
      "- Art. 1º Primeiro.",
      "- § 1º Segundo.",
      pageBreakMarker,
      "- Art. 2º Terceiro.",
    ].join("\n"));
    expect(blocks).toEqual([
      { level: 2, text: "Regulamento", page: 1 },
      { level: null, text: "Este texto continua na linha de baixo.", page: 1 },
      { level: null, text: "Art. 1º Primeiro.", page: 1 },
      { level: null, text: "§ 1º Segundo.", page: 1 },
      { level: null, text: "Art. 2º Terceiro.", page: 2 },
    ]);
  });

  it("keeps a table as one block of its rows, without the rule line, and drops image placeholders", () =>
  {
    const blocks = pdfBlocksOf([
      "| Dia | Abre |",
      "|---|---|",
      "| Segunda | 08:00 |",
      "",
      "<!-- image -->",
      "Fim.",
    ].join("\n"));
    expect(blocks).toEqual([
      { level: null, text: "Dia | Abre\nSegunda | 08:00", page: 1 },
      { level: null, text: "Fim.", page: 1 },
    ]);
  });

  it("cleans soft hyphens and spaces that a PDF leaves in a line, and says nothing for an empty text", () =>
  {
    expect(pdfBlocksOf("atendi\u00admento   ao\u200b público")).toEqual([
      { level: null, text: "atendimento ao público", page: 1 },
    ]);
    expect(pdfBlocksOf("")).toEqual([]);
    expect(pdfBlocksOf(`${pageBreakMarker}\n\n${pageBreakMarker}`)).toEqual([]);
  });
});
