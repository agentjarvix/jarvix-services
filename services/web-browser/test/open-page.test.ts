import { describe, expect, it } from "vitest";
import { openPage, type OpenPageDependencies, type PageLogLine } from "../src/application/open-page.ts";
import {
  type IPageRenderer,
  type PageLimits,
  PageRefusedError,
  type RenderedPage,
} from "../src/domain/page-renderer.ts";
import { Lane } from "../src/domain/services/lane.ts";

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
  let time = 1000;
  return {
    renderer,
    lines,
    dependencies: {
      lanes: { CONVERSATION: new Lane(3), SITE: new Lane(1) },
      renderer,
      settings: { conversationMs: 8000, siteMs: 20000, maxBytes: 5 * 1024 * 1024 },
      log: (line) => lines.push(line),
      now: () =>
      {
        time += 25;
        return time;
      },
    },
  };
}

const never = new AbortController().signal;
const address = "https://example.test/horarios";

describe("Opening a page", () =>
{
  it("gives the page, with the time of its lane, and logs who asked and how long, never the address", async () =>
  {
    const { renderer, lines, dependencies } = setup();
    expect(await openPage(dependencies, "knowledge-base", "SITE", address, never)).toEqual({
      status: "OPENED",
      page: drawn,
    });
    expect(renderer.asked[0]?.limits).toEqual({ timeoutMs: 20000, maxBytes: 5 * 1024 * 1024 });
    await openPage(dependencies, "knowledge-base", "CONVERSATION", address, never);
    expect(renderer.asked[1]?.limits.timeoutMs).toBe(8000);
    expect(lines).toEqual([
      { caller: "knowledge-base", lane: "SITE", outcome: "OPENED", milliseconds: 25 },
      { caller: "knowledge-base", lane: "CONVERSATION", outcome: "OPENED", milliseconds: 25 },
    ]);
    expect(JSON.stringify(lines)).not.toContain("example");
  });

  it("gives a page less time when whoever asks wants less, and never more than its lane", async () =>
  {
    const { renderer, dependencies } = setup();
    await openPage(dependencies, "knowledge-base", "SITE", address, never, 5);
    await openPage(dependencies, "knowledge-base", "CONVERSATION", address, never, 30);
    expect(renderer.asked.map((asked) => asked.limits.timeoutMs)).toEqual([5000, 8000]);
  });

  it("refuses an address that is not public before it takes a place or opens anything", async () =>
  {
    const { renderer, lines, dependencies } = setup();
    for (const bad of ["http://10.0.0.5/", "file:///etc/passwd", "http://localhost/", "nonsense"])
    {
      expect(await openPage(dependencies, "knowledge-base", "SITE", bad, never)).toMatchObject({
        status: "REFUSED",
        code: "NOT_PUBLIC",
      });
    }
    expect(renderer.asked).toEqual([]);
    expect(dependencies.lanes.SITE.inUse).toBe(0);
    expect(lines.every((line) => line.outcome === "NOT_PUBLIC")).toBe(true);
  });

  it("says busy at once when a lane has no free place, and keeps the lanes apart", async () =>
  {
    const { renderer, lines, dependencies } = setup();
    let open: () => void = () => undefined;
    renderer.hold = new Promise<void>((resolve) =>
    {
      open = resolve;
    });
    const first = openPage(dependencies, "knowledge-base", "SITE", address, never);
    await Promise.resolve();
    expect(dependencies.lanes.SITE.inUse).toBe(1);
    // The reading of a site has one place and it is taken: busy, at once, with no queue and no page opened.
    expect(await openPage(dependencies, "knowledge-base", "SITE", address, never)).toMatchObject({
      status: "REFUSED",
      code: "BUSY",
    });
    expect(renderer.asked).toHaveLength(1);
    // A conversation still has its own places.
    const conversation = openPage(dependencies, "knowledge-base", "CONVERSATION", address, never);
    await Promise.resolve();
    expect(dependencies.lanes.CONVERSATION.inUse).toBe(1);
    open();
    expect((await first).status).toBe("OPENED");
    expect((await conversation).status).toBe("OPENED");
    expect(lines.map((line) => line.outcome).toSorted()).toEqual(["BUSY", "OPENED", "OPENED"]);
    expect(dependencies.lanes.SITE.inUse).toBe(0);
  });

  it("answers a conversation busy when its own three places are taken, even when the site lane is free", async () =>
  {
    const { renderer, dependencies } = setup();
    let open: () => void = () => undefined;
    renderer.hold = new Promise<void>((resolve) =>
    {
      open = resolve;
    });
    const held = [1, 2, 3].map(() =>
      openPage(dependencies, "knowledge-base", "CONVERSATION", address, never)
    );
    await Promise.resolve();
    expect(await openPage(dependencies, "knowledge-base", "CONVERSATION", address, never)).toMatchObject({
      code: "BUSY",
    });
    open();
    await Promise.all(held);
  });

  it("gives the place back when the page is refused or the engine fails, and tells the reason that is fit to tell", async () =>
  {
    const { renderer, lines, dependencies } = setup();
    renderer.outcome = new PageRefusedError("TOO_LARGE", "The page is too large to be read");
    expect(await openPage(dependencies, "knowledge-base", "SITE", address, never)).toEqual({
      status: "REFUSED",
      code: "TOO_LARGE",
      message: "The page is too large to be read",
    });
    renderer.outcome = new Error("net::ERR_NAME_NOT_RESOLVED at https://example.test/horarios");
    expect(await openPage(dependencies, "knowledge-base", "SITE", address, never)).toEqual({
      status: "REFUSED",
      code: "CANNOT_OPEN",
      message: "The page could not be opened",
    });
    expect(dependencies.lanes.SITE.inUse).toBe(0);
    expect(lines.map((line) => line.outcome)).toEqual(["TOO_LARGE", "FAILED"]);
  });
});
