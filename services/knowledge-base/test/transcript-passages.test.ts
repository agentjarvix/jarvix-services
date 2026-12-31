import { expect, it } from "vitest";
import { transcriptPassages } from "../src/infrastructure/transcript/transcript-passages.ts";
import { passageTextLimit } from "../src/infrastructure/web/page-passages.ts";

it("keeps a short transcript as it was said, in one passage marked to be confirmed", () =>
{
  expect(transcriptPassages(" We open at nine.\nLunch is thirty. ")).toEqual([{
    path: "p-1",
    parentPath: null,
    heading: null,
    text: "We open at nine. Lunch is thirty.",
    scanned: true,
  }]);
});

it("has no passage without words", () =>
{
  expect(transcriptPassages(" \n ")).toEqual([]);
});

it("divides a long transcript between sentences, and loses no word", () =>
{
  const sentences = Array.from(
    { length: 200 },
    (_, index) => `Dish ${String(index)} costs thirty reais, always.`,
  );
  const texts = transcriptPassages(sentences.join(" ")).map(({ text }) => text);
  expect(texts.length).toBeGreaterThan(1);
  expect(texts.every((text) => text.length <= passageTextLimit && text.endsWith("always."))).toBe(true);
  expect(texts.join(" ")).toBe(sentences.join(" "));
});

it("divides one sentence that never ends at a space", () =>
{
  const words = Array.from({ length: 1000 }, (_, index) => `word${String(index)}`).join(" ");
  const texts = transcriptPassages(words).map(({ text }) => text);
  expect(texts.every((text) => text.length <= passageTextLimit)).toBe(true);
  expect(texts.join(" ")).toBe(words);
});
