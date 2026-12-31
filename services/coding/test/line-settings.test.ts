import { expect, it } from "vitest";
import { lineSettings } from "../src/application/line/line-settings.ts";

const asked = { CODING_PLACES: "4", CODING_TENANT_MOST: "2", CODING_LONGEST_WAIT_MINUTES: "30" };

it("begins with 60 minutes and US$ 3 for each piece of work", () =>
{
  expect(lineSettings(asked)).toEqual({
    places: 4,
    tenantMost: 2,
    longestWaitSeconds: 1800,
    timeLimitSeconds: 3600,
    moneyLimitUsd: 3,
  });
});

it("takes other limits from the environment", () =>
{
  expect(lineSettings({ ...asked, CODING_TIME_LIMIT_MINUTES: "20", CODING_MONEY_LIMIT_USD: "1.5" }))
    .toMatchObject({ timeLimitSeconds: 1200, moneyLimitUsd: 1.5 });
});

it.each(["CODING_PLACES", "CODING_TENANT_MOST", "CODING_LONGEST_WAIT_MINUTES"])(
  "does not start without %s, and says its name",
  (name) =>
  {
    expect(() => lineSettings({ ...asked, [name]: " " })).toThrow(name);
  },
);

it.each(["0", "-1", "1.5", "many"])("refuses %s places", (places) =>
{
  expect(() => lineSettings({ ...asked, CODING_PLACES: places })).toThrow("CODING_PLACES");
});
