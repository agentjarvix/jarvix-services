import { expect, it } from "vitest";
import { passageTextLimit } from "../src/infrastructure/web/page-passages.ts";
import { sitePage } from "../src/infrastructure/web/site-page.ts";

const url = "https://sistema.exemplo.test/aluno?tela=3#notas";

it("keeps the address as it is and the text a paragraph to a line, with the same hash for the same words", () =>
{
  const page = sitePage({ url, title: "Aluno", text: "  Secretaria \n\n\tAbre   às oito.\n" });
  expect(page).toMatchObject({
    address: url,
    title: "Aluno",
    scanned: false,
    passages: [{ path: "p-1", text: "Secretaria\nAbre às oito.", heading: null }],
  });
  expect(sitePage({ url, title: "Outro", text: "Secretaria\nAbre às oito." }).textHash).toBe(page.textHash);
  expect(sitePage({ url, title: "Aluno", text: "Secretaria\nAbre às nove." }).textHash).not.toBe(
    page.textHash,
  );
});

it("divides a long page and loses nothing of it", () =>
{
  const lines = Array.from({ length: 200 }, (_, index) => `Linha ${String(index)} ${"x".repeat(50)}`);
  const { passages } = sitePage({ url, title: "Aluno", text: lines.join("\n") });
  expect(passages.length).toBeGreaterThan(1);
  expect(passages.every(({ text }) => text.length <= passageTextLimit)).toBe(true);
  expect(passages.map(({ text }) => text).join("\n")).toBe(lines.join("\n"));
});
