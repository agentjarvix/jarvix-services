import { expect, it } from "vitest";
import { serveLine, silentSeconds, startSeconds } from "../src/application/line/serve-line.ts";
import type { WorkRequest } from "../src/domain/entities/line/work-request.ts";

function request(id: string): WorkRequest
{
  return {
    scope: { platformId: "app", tenantId: "tenant", agentId: "helper" },
    id,
    personId: "person",
    state: "RUNNING",
    limits: { tenantMost: 1, timeLimitSeconds: 60 },
    endReason: null,
    outcome: null,
    machineSeconds: null,
  };
}

it("ends the overdue ones, begins everyone who gets a place, and looks again after each ring", async () =>
{
  const stop = new AbortController();
  const events: string[] = [];
  const next = [request("first"), request("second"), null, request("third"), null];
  let waits = 0;
  await serveLine({
    line: {
      endOverdue: (silent, start) =>
      {
        expect([silent, start]).toEqual([silentSeconds, startSeconds]);
        events.push("end overdue");
        return Promise.resolve([]);
      },
      takePlace: (places) =>
      {
        expect(places).toBe(4);
        return Promise.resolve(next.shift() ?? null);
      },
    },
    bell: {
      wait: () =>
      {
        events.push("wait");
        waits += 1;
        if (waits === 2) stop.abort();
        return Promise.resolve();
      },
    },
    places: 4,
    begin: ({ id }) => events.push(`begin ${id}`),
    logError: () => events.push("error"),
  }, stop.signal);
  expect(events).toEqual([
    "end overdue",
    "begin first",
    "begin second",
    "wait",
    "end overdue",
    "begin third",
    "wait",
  ]);
});

it("goes on after the database fails", async () =>
{
  const stop = new AbortController();
  const failures: unknown[] = [];
  const begun: string[] = [];
  let looks = 0;
  await serveLine({
    line: {
      endOverdue: () => Promise.resolve([]),
      takePlace: () =>
      {
        looks += 1;
        if (looks === 1) return Promise.reject(new Error("no database"));
        return Promise.resolve(looks === 2 ? request("first") : null);
      },
    },
    bell: {
      wait: () =>
      {
        if (looks > 2) stop.abort();
        return Promise.resolve();
      },
    },
    places: 1,
    begin: ({ id }) => begun.push(id),
    logError: (_message, error) => failures.push(error),
  }, stop.signal);
  expect(failures).toHaveLength(1);
  expect(begun).toEqual(["first"]);
});
