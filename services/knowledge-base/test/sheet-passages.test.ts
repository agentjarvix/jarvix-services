import { describe, expect, it } from "vitest";
import { sheetPassages } from "../src/infrastructure/office/sheet-passages.ts";
import { passageTextLimit } from "../src/infrastructure/web/page-passages.ts";

describe("The passages of a spreadsheet", () =>
{
  it("says the sheet of each table, so that the prices of two branches are told apart", () =>
  {
    const price = (value: number): string => `| Serviço | Preço |\n| - | - |\n| Corte | ${String(value)} |`;
    const passages = sheetPassages([
      { name: "Centro", markdown: `Tabela de 2026\n\n${price(50)}` },
      { name: "Vazia", markdown: "" },
      { name: "Norte", markdown: price(60) },
    ]);
    expect(passages.map(({ heading, path, text }) => ({ heading, path, text }))).toEqual([
      {
        heading: "Centro",
        path: "centro",
        text: "Centro\nTabela de 2026\nServiço | Preço\nCorte | 50",
      },
      { heading: "Norte", path: "norte", text: "Norte\nServiço | Preço\nCorte | 60" },
    ]);
  });

  it("begins every piece of a long table with its first row, and leaves no row out", () =>
  {
    const rows = Array.from(
      { length: 400 },
      (_, index) => `| Produto ${String(index)} | ${String(index)},90 |`,
    );
    const passages = sheetPassages([
      { name: "Preços", markdown: ["| Produto | Preço |", "| - | - |", ...rows].join("\n") },
    ]);
    expect(passages.length).toBeGreaterThan(1);
    for (const { text } of passages)
    {
      expect(text.startsWith("Preços\nProduto | Preço\nProduto ")).toBe(true);
      expect(text.length).toBeLessThanOrEqual(passageTextLimit);
    }
    const said = passages.flatMap(({ text }) => text.split("\n").slice(2));
    expect(said).toEqual(rows.map((row) => row.slice(2, -2)));
  });

  it("gives the characters that Markdown writes in another way as the sheet has them", () =>
  {
    const [passage] = sheetPassages([{ name: "Combos", markdown: "| Corte &#124; barba | P&amp;B |" }]);
    expect(passage?.text).toBe("Combos\nCorte | barba | P&B");
  });
});
