import { describe, expect, it } from "vitest";
import { Lane } from "../src/domain/services/lane.ts";

describe("A lane", () =>
{
  it("gives its places at once and says nothing is free when they are taken, without a queue", () =>
  {
    const lane = new Lane(2);
    const first = lane.tryTake();
    const second = lane.tryTake();
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(lane.tryTake()).toBeNull();
    expect(lane.inUse).toBe(2);
  });

  it("gives a place back once, even when it is released twice", () =>
  {
    const lane = new Lane(1);
    const release = lane.tryTake();
    release?.();
    release?.();
    expect(lane.inUse).toBe(0);
    expect(lane.tryTake()).not.toBeNull();
    expect(lane.tryTake()).toBeNull();
  });

  it("has at least one place", () =>
  {
    expect(() => new Lane(0)).toThrow("at least one place");
    expect(() => new Lane(1.5)).toThrow();
  });
});
