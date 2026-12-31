import { describe, expect, it } from "vitest";
import { type PdfBlock, pdfBlocksOf } from "../src/infrastructure/pdf/pdf-markdown.ts";
import {
  documentPassages,
  lawPassages,
  looksLikeLaw,
  pdfPassages,
  pdfTitleOf,
  romanNumber,
} from "../src/infrastructure/pdf/pdf-passages.ts";

function blocksOf(...lines: readonly string[]): readonly PdfBlock[]
{
  return pdfBlocksOf(lines.join("\n\n"));
}

const law = [
  "## LEI Nº 1",
  "Dispõe sobre o museu.",
  "## CAPÍTULO I",
  "- Art. 1º O museu abre de terça a domingo.",
  "- § 1º Fecha nos feriados.",
  "- § 2º Abre na véspera quando:",
  "- I - for sábado;",
  "- II - houver evento;",
  "- a) público;",
  "- Parágrafo único. Vale para todos.",
  "- Art. 2º O ingresso custa vinte reais.",
  "## CAPÍTULO II",
  "- Art. 3º A visita é guiada.",
] as const;

describe("The passages of a law", () =>
{
  it("divides by article, paragraph, item and subitem, named by their numbers", () =>
  {
    const passages = lawPassages(blocksOf(...law), new Set());
    expect(passages.map((passage) => passage.path)).toEqual([
      "preamble",
      "art-1",
      "art-1/par-1",
      "art-1/par-2",
      "art-1/par-2/inc-1",
      "art-1/par-2/inc-2",
      "art-1/par-2/inc-2/ali-a",
      "art-1/par-unico",
      "art-2",
      "art-3",
    ]);
    const second = passages.find((passage) => passage.path === "art-1/par-2/inc-2");
    expect(second).toMatchObject({ parentPath: "art-1/par-2", heading: "inciso II" });
    expect(second?.text).toBe("LEI Nº 1 › CAPÍTULO I › Art. 1 › § 2 › inciso II\nII - houver evento;");
    expect(passages.find((passage) => passage.path === "art-3")?.text).toBe(
      "LEI Nº 1 › CAPÍTULO II › Art. 3\nArt. 3º A visita é guiada.",
    );
    expect(passages.find((passage) => passage.path === "art-1")).toMatchObject({
      parentPath: null,
      scanned: false,
    });
  });

  it("keeps the path of an article when another article is added before it or the text changes", () =>
  {
    const before = lawPassages(blocksOf(...law), new Set()).map((passage) => passage.path);
    const changed = law.flatMap((line) => line.startsWith("- Art. 1º") ? ["- Art. 0º Novo.", line] : [line]);
    const after = lawPassages(blocksOf(...changed.map((line) => line.replace("vinte", "trinta"))), new Set())
      .map((
        passage,
      ) => passage.path);
    expect(after.filter((path) => path !== "art-0")).toEqual(before);
  });

  it("splits an article that holds the next one in the same block, after the end of a sentence", () =>
  {
    const passages = lawPassages(
      blocksOf(
        "Art. 1º Primeiro. Art. 2º Segundo. § 1º Um; § 2º Dois.",
        "Art. 3º Terceiro.",
        "Art. 4º Quarto.",
      ),
      new Set(),
    );
    expect(passages.map((passage) => passage.path)).toEqual([
      "art-1",
      "art-2",
      "art-2/par-1",
      "art-2/par-2",
      "art-3",
      "art-4",
    ]);
  });

  it("names an article with a letter, repeated numbers apart, and what comes before the first article as the preamble", () =>
  {
    const passages = lawPassages(
      blocksOf(
        "Considerando o museu.",
        "Art. 5º-A Primeiro.",
        "Art. 5º Segundo.",
        "Art. 5º Repetido.",
        "Art. 6º Seis.",
      ),
      new Set(),
    );
    expect(passages.map((passage) => passage.path)).toEqual([
      "preamble",
      "art-5-a",
      "art-5",
      "art-5#2",
      "art-6",
    ]);
  });

  it("marks a passage as scanned when any page it spans is scanned", () =>
  {
    const twoPages: readonly PdfBlock[] = [
      { level: null, text: "Art. 1º Começa na primeira página", page: 1 },
      { level: null, text: "e continua na segunda.", page: 2 },
      { level: null, text: "Art. 2º Inteiro na primeira.", page: 1 },
      { level: null, text: "Art. 3º Terceira.", page: 3 },
      { level: null, text: "Art. 4º Quarta.", page: 4 },
    ];
    const passages = lawPassages(twoPages, new Set([2, 3]));
    expect(passages.map((passage) => [passage.path, passage.scanned])).toEqual([
      ["art-1", true],
      ["art-2", false],
      ["art-3", true],
      ["art-4", false],
    ]);
  });

  it("says the page where each passage starts, also for the pieces of an article that goes on for pages", () =>
  {
    const passages = lawPassages([
      { level: null, text: "Art. 1º Começa na segunda página.", page: 2 },
      { level: null, text: "palavra ".repeat(280).trim(), page: 3 },
      { level: null, text: "outra ".repeat(390).trim(), page: 5 },
      { level: null, text: "Art. 2º Dois. Art. 3º Três.", page: 6 },
    ], new Set());
    expect(passages.map(({ page, path }) => [path, page])).toEqual([
      ["art-1/p-1", 2],
      ["art-1/p-2", 5],
      ["art-2", 6],
      ["art-3", 6],
    ]);
    expect(
      documentPassages([
        { level: null, text: "Antes de qualquer título.", page: 1 },
        { level: 1, text: "Preços", page: 2 },
        { level: 2, text: "Corte", page: 2 },
        { level: null, text: "Corte: R$ 50.", page: 3 },
        { level: null, text: "Corte: R$ 50.", page: 4 },
        { level: 2, text: "Barba", page: 4 },
        { level: null, text: "Barba: R$ 30.", page: 4 },
      ], new Set()).map(({ page, path }) => [path, page]),
    ).toEqual([["p-1", 1], ["precos/corte", 3], ["precos/barba", 4]]);
  });

  it("cuts a long article into pieces that name their article", () =>
  {
    const long = `Art. 1º ${"palavra ".repeat(700)}`;
    const passages = lawPassages(blocksOf(long, "Art. 2º Dois.", "Art. 3º Três."), new Set());
    const pieces = passages.filter((passage) => passage.path.startsWith("art-1"));
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.map((piece) => piece.path)[0]).toBe("art-1/p-1");
    expect(pieces.every((piece) => piece.text.startsWith("Art. 1\n"))).toBe(true);
    expect(pieces.map((piece) => piece.parentPath)).toEqual(pieces.map(() => null));
  });

  it("reads Roman numerals", () =>
  {
    expect([romanNumber("I"), romanNumber("IV"), romanNumber("IX"), romanNumber("XIV"), romanNumber("MCMXC")])
      .toEqual([
        1,
        4,
        9,
        14,
        1990,
      ]);
  });
});

describe("The passages of a PDF that is not a law", () =>
{
  const lista = blocksOf(
    "# Lista de preços",
    "Valores de 2026.",
    "## Consultas",
    "A consulta custa 100 reais.",
    "## Exames",
    "O exame custa 50 reais.",
  );

  it("takes a law for a law and anything else by its headings", () =>
  {
    expect(looksLikeLaw(blocksOf(...law))).toBe(true);
    expect(looksLikeLaw(lista)).toBe(false);
    expect(pdfPassages(lista, new Set()).map((passage) => passage.path)).toEqual([
      "lista-de-precos",
      "lista-de-precos/consultas",
      "lista-de-precos/exames",
    ]);
    expect(pdfTitleOf(lista)).toBe("Lista de preços");
    expect(pdfTitleOf(blocksOf("Só texto."))).toBeNull();
  });

  it("marks a passage as scanned when a paragraph in it begins on a scanned page", () =>
  {
    const blocks: readonly PdfBlock[] = [
      { level: 2, text: "Aviso", page: 1 },
      { level: null, text: "O atendimento é de segunda a sexta.", page: 1 },
      { level: 2, text: "Taxas", page: 2 },
      { level: null, text: "A taxa de inscrição é de cinquenta reais.", page: 2 },
    ];
    expect(documentPassages(blocks, new Set([2])).map((passage) => [passage.path, passage.scanned])).toEqual([
      ["aviso", false],
      ["taxas", true],
    ]);
  });
});
