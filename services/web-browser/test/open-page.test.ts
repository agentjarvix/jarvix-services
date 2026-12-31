import { describe, expect, it, vi } from "vitest";
import { openPage, type OpenPageDependencies, type PageLogLine } from "../src/application/open-page.ts";
import {
  type IPageRenderer,
  type PageLimits,
  PageRefusedError,
  type RenderedPage,
} from "../src/domain/page-renderer.ts";
import { MemoryBrowserLine, ownerOf, podOf } from "./memory-browser-line.ts";

const drawn: RenderedPage = {
  finalAddress: "https://example.test/horarios",
  httpStatus: 200,
  contentType: "text/html; charset=utf-8",
  html: "<!DOCTYPE html><html><body><h1>Opening hours</h1></body></html>",
};

/** A page the renderer was asked for. */
interface AskedPage
{
  readonly address: string;
  readonly limits: PageLimits;
}

/** What each test starts from. */
interface Setup
{
  readonly renderer: FakeRenderer;
  readonly lines: PageLogLine[];
  readonly line: MemoryBrowserLine;
  readonly dependencies: OpenPageDependencies;
}

/** A renderer the test controls: what it gives, what it was asked, and when it finishes. */
class FakeRenderer implements IPageRenderer
{
  public readonly asked: AskedPage[] = [];
  public outcome: RenderedPage | Error = drawn;
  public hold: Promise<void> = Promise.resolve();

  public async render(address: string, limits: PageLimits): Promise<RenderedPage>
  {
    this.asked.push({ address, limits });
    await this.hold;
    if (this.outcome instanceof Error) throw this.outcome;
    return this.outcome;
  }

  public close(): Promise<void>
  {
    return Promise.resolve();
  }
}

function setup(): Setup
{
  const renderer = new FakeRenderer();
  const lines: PageLogLine[] = [];
  const line = new MemoryBrowserLine();
  let time = 1000;
  return {
    renderer,
    lines,
    line,
    dependencies: {
      places: podOf(line),
      renderer,
      settings: { conversationMs: 8000, siteMs: 20000, maxBytes: 5 * 1024 * 1024 },
      log: (logged) => lines.push(logged),
      now: () =>
      {
        time += 25;
        return time;
      },
    },
  };
}

const never = new AbortController().signal;
const knowledgeBase = ownerOf("knowledge-base");
const address = "https://example.test/horarios";

describe("Opening a page", () =>
{
  it("gives the page, with the time of its lane, and logs who asked and how long, never the address", async () =>
  {
    const { renderer, lines, dependencies } = setup();
    expect(await openPage(dependencies, knowledgeBase, "SITE", address, never)).toEqual({
      status: "OPENED",
      page: drawn,
    });
    expect(renderer.asked[0]?.limits).toEqual({ timeoutMs: 20000, maxBytes: 5 * 1024 * 1024 });
    await openPage(dependencies, knowledgeBase, "CONVERSATION", address, never);
    expect(renderer.asked[1]?.limits.timeoutMs).toBe(7975);
    const times = { milliseconds: 50, waitedMilliseconds: 25, machineSeconds: 7 };
    expect(lines).toEqual([
      { caller: "knowledge-base", lane: "SITE", outcome: "OPENED", ...times },
      { caller: "knowledge-base", lane: "CONVERSATION", outcome: "OPENED", ...times },
    ]);
    expect(JSON.stringify(lines)).not.toContain("example");
  });

  it("gives a page less time when whoever asks wants less, and never more than its lane", async () =>
  {
    const { renderer, dependencies } = setup();
    await openPage(dependencies, knowledgeBase, "SITE", address, never, { seconds: 5 });
    await openPage(dependencies, knowledgeBase, "CONVERSATION", address, never, { seconds: 30 });
    expect(renderer.asked.map((asked) => asked.limits.timeoutMs)).toEqual([5000, 7975]);
  });

  it("refuses an address that is not public before it takes a place or opens anything", async () =>
  {
    const { renderer, lines, line, dependencies } = setup();
    for (const bad of ["http://10.0.0.5/", "file:///etc/passwd", "http://localhost/", "nonsense"])
    {
      expect(await openPage(dependencies, knowledgeBase, "SITE", bad, never)).toMatchObject({
        status: "REFUSED",
        code: "NOT_PUBLIC",
      });
    }
    expect(renderer.asked).toEqual([]);
    expect(line.requests).toEqual([]);
    expect(lines.every((logged) => logged.outcome === "NOT_PUBLIC")).toBe(true);
  });

  it("waits in the line for a place, says busy when its time passes, and keeps the lanes apart", async () =>
  {
    const { renderer, lines, dependencies } = setup();
    let open: () => void = () => undefined;
    renderer.hold = new Promise<void>((resolve) =>
    {
      open = resolve;
    });
    const first = openPage(dependencies, knowledgeBase, "SITE", address, never);
    await vi.waitFor(() => expect(renderer.asked).toHaveLength(1));
    // The reading of a site has one place and it is taken: this one has no turn within its second.
    expect(await openPage(dependencies, knowledgeBase, "SITE", address, never, { seconds: 1 })).toMatchObject(
      {
        status: "REFUSED",
        code: "BUSY",
      },
    );
    expect(renderer.asked).toHaveLength(1);
    // A conversation still has its own places.
    const conversation = openPage(dependencies, knowledgeBase, "CONVERSATION", address, never);
    await vi.waitFor(() => expect(renderer.asked).toHaveLength(2));
    // And this one waits, and gets the place when the first page is done, with its whole time.
    const waiting = openPage(dependencies, knowledgeBase, "SITE", address, never);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(renderer.asked).toHaveLength(2);
    open();
    for (const page of [first, conversation, waiting]) expect((await page).status).toBe("OPENED");
    expect(renderer.asked[2]?.limits.timeoutMs).toBe(20000);
    expect(lines.map((line) => line.outcome).toSorted()).toEqual(["BUSY", "OPENED", "OPENED", "OPENED"]);
    expect(dependencies.places.open).toBe(0);
  });

  it("without waiting, gives the page when a place is free now and says busy at once when none is", async () =>
  {
    const { renderer, line, dependencies } = setup();
    let open: () => void = () => undefined;
    renderer.hold = new Promise<void>((resolve) =>
    {
      open = resolve;
    });
    const noWait = { seconds: 8, waitSeconds: 0 };
    const first = openPage(dependencies, knowledgeBase, "SITE", address, never, noWait);
    await vi.waitFor(() => expect(renderer.asked).toHaveLength(1));
    expect(renderer.asked[0]?.limits.timeoutMs).toBe(8000);
    // Far less than the second that the line has to answer.
    const asked = performance.now();
    expect(await openPage(dependencies, knowledgeBase, "SITE", address, never, noWait)).toMatchObject({
      status: "REFUSED",
      code: "BUSY",
    });
    expect(performance.now() - asked).toBeLessThan(500);
    expect(line.requests.map(({ state }) => state)).toEqual(["RUNNING", "DONE"]);
    open();
    expect((await first).status).toBe("OPENED");
    expect(dependencies.places.open).toBe(0);
  });

  it("opens nothing when whoever asked went away while it waited, or when the line cannot be reached", async () =>
  {
    const { renderer, line, dependencies } = setup();
    const gone = new AbortController();
    gone.abort();
    expect(await openPage(dependencies, knowledgeBase, "SITE", address, gone.signal)).toMatchObject({
      code: "BUSY",
    });
    line.down = true;
    expect(await openPage(dependencies, knowledgeBase, "SITE", address, never)).toMatchObject({
      code: "BUSY",
    });
    expect(renderer.asked).toEqual([]);
    expect(dependencies.places.open).toBe(0);
  });

  it("gives the place back when the page is refused or the engine fails, and tells the reason that is fit to tell", async () =>
  {
    const { renderer, lines, dependencies } = setup();
    renderer.outcome = new PageRefusedError("TOO_LARGE", "The page is too large to be read");
    expect(await openPage(dependencies, knowledgeBase, "SITE", address, never)).toEqual({
      status: "REFUSED",
      code: "TOO_LARGE",
      message: "The page is too large to be read",
    });
    renderer.outcome = new Error("net::ERR_NAME_NOT_RESOLVED at https://example.test/horarios");
    expect(await openPage(dependencies, knowledgeBase, "SITE", address, never)).toEqual({
      status: "REFUSED",
      code: "CANNOT_OPEN",
      message: "The page could not be opened",
    });
    expect(dependencies.places.open).toBe(0);
    expect(lines.map((line) => line.outcome)).toEqual(["TOO_LARGE", "FAILED"]);
  });
});
