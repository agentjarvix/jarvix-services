import { describe, expect, it } from "vitest";
import type { GivenPlace, PlacesInLine, SessionHolder } from "../src/application/places-in-line.ts";
import type { GivenRequest, PlaceKind } from "../src/domain/repositories/i-browser-line.ts";
import { MemoryBrowserLine, ownerOf, podOf } from "./memory-browser-line.ts";

const never = new AbortController().signal;

/** Keeps what the line gave a pod. */
class Holder implements SessionHolder
{
  public readonly ids: string[] = [];

  public given(request: GivenRequest): void
  {
    this.ids.push(request.id);
  }

  public lost(): void
  {
    // Not what these tests are about.
  }
}

function ask(
  places: PlacesInLine,
  kind: PlaceKind,
  tenantId = "tenant-a",
  waitMs = 1000,
  signal = never,
): Promise<GivenPlace | null>
{
  return places.ask({ kind, owner: ownerOf("runtime", tenantId), waitMs }, signal);
}

function settled(): Promise<void>
{
  return new Promise((resolve) => setTimeout(resolve, 10));
}

describe("The places of a pod in the line", () =>
{
  it("gives a session that waits in a full pod to another pod with a free place", async () =>
  {
    const line = new MemoryBrowserLine();
    const full = podOf(line, { session: 1, pod: "10.0.0.1:3000" });
    full.takeSessions(new Holder());
    expect(await ask(full, "SESSION")).toMatchObject({ pod: "10.0.0.1:3000" });
    const waiting = ask(full, "SESSION");
    await settled();
    const holder = new Holder();
    const fresh = podOf(line, { session: 1, pod: "10.0.0.2:3000" });
    fresh.takeSessions(holder);
    await fresh.serve();
    const given = await waiting;
    expect(given?.pod).toBe("10.0.0.2:3000");
    expect(holder.ids).toEqual([given?.id]);
  });

  it("keeps a tenant at its most waiting, and lets another tenant in", async () =>
  {
    const places = podOf(new MemoryBrowserLine(), { session: 3, tenantMost: 1 });
    places.takeSessions(new Holder());
    const first = await ask(places, "SESSION");
    const second = ask(places, "SESSION");
    expect(await ask(places, "SESSION", "tenant-b")).not.toBeNull();
    let answered = false;
    void second.then(() =>
    {
      answered = true;
    });
    await settled();
    expect(answered).toBe(false);
    await places.free(first?.id ?? "");
    expect(await second).not.toBeNull();
  });

  it("gives no session to a pod that is leaving, and one that waits there still gets a place in another", async () =>
  {
    const line = new MemoryBrowserLine();
    const leaving = podOf(line, { pod: "10.0.0.1:3000" });
    leaving.takeSessions(new Holder());
    leaving.leave();
    const waiting = ask(leaving, "SESSION");
    await settled();
    expect(leaving.open).toBe(1);
    podOf(line, { pod: "10.0.0.2:3000" }).takeSessions(new Holder());
    const other = podOf(line, { pod: "10.0.0.3:3000" });
    other.takeSessions(new Holder());
    await other.serve();
    expect((await waiting)?.pod).toBe("10.0.0.3:3000");
    expect(leaving.open).toBe(0);
  });

  it("leaves nothing in the line when the time passes or whoever asked goes away, and no place is lost", async () =>
  {
    const line = new MemoryBrowserLine();
    const places = podOf(line, { site: 1 });
    const held = await ask(places, "SITE");
    expect(await ask(places, "SITE", "tenant-a", 10)).toBeNull();
    const gone = new AbortController();
    const waiting = ask(places, "SITE", "tenant-a", 1000, gone.signal);
    await settled();
    gone.abort();
    expect(await waiting).toBeNull();
    await places.free(held?.id ?? "");
    expect(line.requests.map((entry) => entry.state)).toEqual(["DONE", "DONE", "DONE"]);
    expect(places.open).toBe(0);
    expect(await ask(places, "SITE")).not.toBeNull();
  });

  it("without waiting, still gets a free place when the pod is busy giving another one", async () =>
  {
    const line = new MemoryBrowserLine();
    const places = podOf(line, { site: 2 });
    let go: () => void = () => undefined;
    const held = new Promise<void>((resolve) =>
    {
      go = resolve;
    });
    const giveNext = line.giveNext.bind(line);
    line.giveNext = async (kind, pod, mosts) =>
    {
      const given = await giveNext(kind, pod, mosts);
      await held;
      return given;
    };
    const first = ask(places, "SITE");
    await settled();
    const second = ask(places, "SITE", "tenant-b", 0);
    await settled();
    go();
    expect(await first).not.toBeNull();
    expect(await second).not.toBeNull();
  });

  it("gives a page's place back when its turn comes just as whoever asked goes away", async () =>
  {
    const line = new MemoryBrowserLine();
    const places = podOf(line, { site: 1 });
    const gone = new AbortController();
    const giveNext = line.giveNext.bind(line);
    line.giveNext = async (kind, pod, mosts) =>
    {
      const given = await giveNext(kind, pod, mosts);
      if (given !== null) gone.abort();
      return given;
    };
    expect(await ask(places, "SITE", "tenant-a", 1000, gone.signal)).toBeNull();
    await settled();
    expect(places.open).toBe(0);
    line.giveNext = giveNext;
    expect(await ask(places, "SITE")).not.toBeNull();
  });

  it("gives nobody a place while the line cannot be reached, says so, and serves again after", async () =>
  {
    const failures: unknown[] = [];
    const line = new MemoryBrowserLine();
    const places = podOf(line, { failures });
    line.down = true;
    expect(await ask(places, "CONVERSATION")).toBeNull();
    expect(failures).toHaveLength(1);
    line.down = false;
    expect(await ask(places, "CONVERSATION")).not.toBeNull();
  });
});
