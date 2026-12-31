import { expect, it } from "vitest";
import { readableHtml } from "../src/domain/services/readable-html.ts";
import { readablePages } from "./support/readable-pages.ts";

it.each(readablePages)("gives the words of $name", ({ html, text }) =>
{
  expect(readableHtml(html)).toBe(text);
});
