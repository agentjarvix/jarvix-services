import { z } from "zod";

const WholeNumberSchema = z.coerce.number().int().positive();

/** The settings of the line, as the environment names them. A value with no default was not decided, so it is asked for. */
const LineEnvironmentSchema = z.object({
  CODING_PLACES: WholeNumberSchema,
  CODING_TENANT_MOST: WholeNumberSchema,
  CODING_LONGEST_WAIT_MINUTES: WholeNumberSchema,
  CODING_TIME_LIMIT_MINUTES: WholeNumberSchema.default(60),
  CODING_MONEY_LIMIT_USD: z.coerce.number().positive().default(3),
});

export interface LineSettings
{
  /** How many computers may run at once, in the whole service. */
  readonly places: number;
  /** For a tenant whose application says no other most. */
  readonly tenantMost: number;
  readonly longestWaitSeconds: number;
  /** For a piece of work whose application says no other limit. */
  readonly timeLimitSeconds: number;
  readonly moneyLimitUsd: number;
}

/** Reads the settings, and fails with the name of each one that is missing or wrong. An empty variable is a missing one. */
export function lineSettings(environment: NodeJS.ProcessEnv): LineSettings
{
  const given = Object.fromEntries(
    Object.entries(environment).filter(([, value]) => value !== undefined && value.trim() !== ""),
  );
  const settings = LineEnvironmentSchema.parse(given);
  return {
    places: settings.CODING_PLACES,
    tenantMost: settings.CODING_TENANT_MOST,
    longestWaitSeconds: settings.CODING_LONGEST_WAIT_MINUTES * 60,
    timeLimitSeconds: settings.CODING_TIME_LIMIT_MINUTES * 60,
    moneyLimitUsd: settings.CODING_MONEY_LIMIT_USD,
  };
}
