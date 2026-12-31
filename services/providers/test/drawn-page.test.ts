import { afterEach, describe, expect, it, vi } from "vitest";
import { TavilySearch } from "../src/infrastructure/tavily/tavily-search.ts";
import {
  type DrawnPageLogFields,
  type DrawnText,
  type NotDrawn,
  type PageDrawer,
  sparsePageCharacters,
} from "../src/infrastructure/web-search/drawn-page.ts";
import { type PageReadResult, readableHtml } from "../src/infrastructure/web-search/public-page-reader.ts";
import { WebSearch } from "../src/infrastructure/web-search/web-search.ts";
import { readablePages } from "./support/readable-pages.ts";

const caller = { platformId: "app", tenantId: "tenant 1", agentId: "agent 1" };
const limits = { timeoutMs: 20_000, maxBytes: 1024, maxRedirects: 3 };
const found = { title: "Lima", url: "https://www.lima.example/contact?name=maria", content: "excerpt" };

afterEach(() =>
{
  vi.useRealTimers();
});

/** Opens the one page of a search, read the simple way as `read` after `readMs`, with a browser that answers `drawn`. */
async function openPage(read: PageReadResult, drawn: DrawnText | NotDrawn, timeoutMs = 20_000, readMs = 0)
{
  vi.useFakeTimers();
  const draw = vi.fn<PageDrawer["draw"]>(() => Promise.resolve(drawn));
  const logged: DrawnPageLogFields[] = [];
  const tavily = new TavilySearch("key");
  vi.spyOn(tavily, "search").mockResolvedValue([found]);
  const search = new WebSearch(
    { reserve: () => Promise.resolve({ month: "2026-12" }), exhaust: () => Promise.resolve() },
    tavily,
    10,
    { drawer: { draw }, log: (fields) => logged.push(fields) },
    () =>
    {
      vi.advanceTimersByTime(readMs);
      return Promise.resolve(read);
    },
  );
  const [source] = await search.search("plumber", 1000);
  if (source === undefined) throw new Error("The search gave no page");
  return { page: await search.open(source, { ...limits, timeoutMs }, caller), draw, logged };
}

describe("The two copies of the page reader", () =>
{
  it.each(readablePages)("reads $name", ({ html, text, isSparse }) =>
  {
    expect(readableHtml(html)).toBe(text);
    expect(text.length < sparsePageCharacters).toBe(isSparse);
  });
});

describe("A page that comes almost empty", () =>
{
  const full = "x".repeat(500);

  it("is drawn by the browser for the tenant of the search, and the log has only the site's domain", async () =>
  {
    const { page, draw, logged } = await openPage(
      { text: "Menu", failure: null },
      { status: "DRAWN", text: full },
    );
    expect(page).toEqual({ text: full, failure: null });
    expect(draw.mock.calls).toEqual([[found.url, caller, 8000]]);
    expect(logged).toEqual([{
      domain: "www.lima.example",
      result: "USED",
      charactersBefore: 4,
      charactersAfter: 500,
      milliseconds: 0,
    }]);
  });

  it("stays as it was read when the drawn page does not say more", async () =>
  {
    const { page, logged } = await openPage(
      { text: "Menu", failure: null },
      { status: "DRAWN", text: "Menu" },
    );
    expect(page).toEqual({ text: "Menu", failure: null });
    expect(logged).toMatchObject([{ result: "SHORTER", charactersAfter: 4 }]);
  });

  it.each(["BUSY", "TIMEOUT", "DOWN", "REFUSED"] as const)(
    "stays as it was read when the browser gives no page: %s",
    async (status) =>
    {
      const { page, logged } = await openPage({ text: "Menu", failure: null }, { status });
      expect(page).toEqual({ text: "Menu", failure: null });
      expect(logged).toMatchObject([{ result: status, charactersBefore: 4, charactersAfter: null }]);
    },
  );

  it("gives the browser half of the time that the simple reading left, and none when that is too little", async () =>
  {
    const read = { text: "", failure: null };
    const drawn = { status: "DRAWN", text: full } as const;
    expect((await openPage(read, drawn, 13_000, 3000)).draw.mock.calls[0]?.[2]).toBe(5000);
    expect((await openPage(read, drawn, 7000, 3000)).draw.mock.calls[0]?.[2]).toBe(2000);
    const late = await openPage(read, drawn, 7000, 3002);
    expect(late.page).toEqual(read);
    expect(late.draw).not.toHaveBeenCalled();
    expect(late.logged).toEqual([]);
  });
});

it("never asks the browser for a page that has text, or for one that could not be read", async () =>
{
  const drawn = { status: "DRAWN", text: "x".repeat(900) } as const;
  const reads: readonly PageReadResult[] = [
    { text: "y".repeat(sparsePageCharacters), failure: null },
    { text: "excerpt", failure: "HTTP_ERROR" },
    { text: "excerpt", failure: "TIMEOUT" },
  ];
  for (const read of reads)
  {
    const { page, draw } = await openPage(read, drawn);
    expect(page).toEqual(read);
    expect(draw).not.toHaveBeenCalled();
  }
});
