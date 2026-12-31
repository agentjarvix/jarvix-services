import { expect, it } from "vitest";
import type { LiveSearchShareSettings } from "../src/domain/repositories/provider/i-live-search-share.ts";
import { checkLiveSearchShareSettings } from "../src/infrastructure/postgresql/quota/postgresql-live-search-share.ts";

const settings: LiveSearchShareSettings = {
  monthlyTotal: 300,
  reserve: 100,
  perCustomer: 100,
  reservedPlatformIds: ["platform-a"],
};

it("takes settings that keep a part for the named platforms, and settings with no reserve at all", () =>
{
  expect(() => checkLiveSearchShareSettings(settings)).not.toThrow();
  expect(() => checkLiveSearchShareSettings({ ...settings, reserve: 0, reservedPlatformIds: [] })).not
    .toThrow();
});

it("refuses a reserve that names no platform to keep it for", () =>
{
  expect(() => checkLiveSearchShareSettings({ ...settings, reservedPlatformIds: [] })).toThrow(
    "names no platform",
  );
});

it("refuses a reserve at or above the total, which would leave the customers nothing", () =>
{
  expect(() => checkLiveSearchShareSettings({ ...settings, reserve: 300 })).toThrow("not below the total");
  expect(() => checkLiveSearchShareSettings({ ...settings, reserve: 301 })).toThrow("not below the total");
});

it("refuses a total or a most per customer that is not a positive whole number, and a reserve that is not a count", () =>
{
  expect(() => checkLiveSearchShareSettings({ ...settings, monthlyTotal: 0 })).toThrow("total");
  expect(() => checkLiveSearchShareSettings({ ...settings, perCustomer: 0 })).toThrow("per customer");
  expect(() => checkLiveSearchShareSettings({ ...settings, perCustomer: 1.5 })).toThrow("per customer");
  expect(() => checkLiveSearchShareSettings({ ...settings, reserve: -1 })).toThrow("reserve");
});
