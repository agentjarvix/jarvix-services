import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  type IRegionRepository,
  RegionCityCandidateSchema,
  RegionCityQuerySchema,
} from "../../domain/repositories/catalog/i-region-repository.ts";
import { type ResultLog, sized } from "./tool-result-size.ts";

/** The most cities one answer carries: what a question offers as options, as Jarvix's tool cut it. */
export const maximumFoundCities = 10;

// A state or country the caller does not give is null.
const FindCityInputSchema = z.strictObject({
  city: RegionCityQuerySchema.shape.city,
  subdivision: RegionCityQuerySchema.shape.subdivision.unwrap().nullable().optional(),
  country: RegionCityQuerySchema.shape.country.unwrap().nullable().optional(),
});
const FindCityOutputSchema = z.strictObject({
  cities: z.array(RegionCityCandidateSchema),
  narrowFirst: z.boolean().describe(
    "More cities match than a question offers: ask something that narrows them.",
  ),
});

/** Jarvix's lookup of the cities a place name may mean, for where a person lives and for a Case's city. */
export function registerCityLookupTools(
  server: McpServer,
  regions: Pick<IRegionRepository, "searchCities">,
  log: ResultLog,
): void
{
  server.registerTool("find_city", {
    description:
      "Find the cities a place name the person gave may mean, with their state, to set where they live or to offer them as choices. Pass a state or province when they named one.",
    inputSchema: FindCityInputSchema.shape,
    outputSchema: FindCityOutputSchema.shape,
    annotations: { readOnlyHint: true },
  }, async (input) =>
    sized(log, "find_city", async () =>
    {
      const found = await regions.searchCities(RegionCityQuerySchema.parse({
        city: input.city,
        ...(input.subdivision == null ? {} : { subdivision: input.subdivision }),
        ...(input.country == null ? {} : { country: input.country }),
      }));
      return { cities: found.slice(0, maximumFoundCities), narrowFirst: found.length > maximumFoundCities };
    }));
}
