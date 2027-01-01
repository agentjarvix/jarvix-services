import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  type IRegionRepository,
  type RegionCityCandidate,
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
/** A city as an option of a question: its own id, and the label that the person sees. */
const CityOptionSchema = z.strictObject({ id: z.uuidv7(), label: z.string().min(1) });
type CityOption = z.infer<typeof CityOptionSchema>;

const FindCityOutputSchema = z.strictObject({
  cities: z.array(RegionCityCandidateSchema),
  choiceOptions: z.array(CityOptionSchema).describe("The same cities, as options the person can tap."),
  narrowFirst: z.boolean().describe(
    "More cities match than a question offers: ask something that narrows them.",
  ),
  countryNotRecognized: z.literal(true).optional().describe(
    "Present only when no city came and the country given is not one the catalog knows: the country is what failed, not the city. Ask the person which country they mean; never say the city is missing.",
  ),
});

type FindCityOutput = z.infer<typeof FindCityOutputSchema>;

/** The label is made here, as Jarvix made it, so a model never writes it. */
function cityOption({ regionId, name, subdivision }: RegionCityCandidate): CityOption
{
  return { id: regionId, label: subdivision === null ? name : `${name} (${subdivision})` };
}

/** Jarvix's lookup of the cities a place name may mean, for where a person lives and for a Case's city. */
export function registerCityLookupTools(
  server: McpServer,
  regions: Pick<IRegionRepository, "searchCities" | "isCountryKnown">,
  log: ResultLog,
): void
{
  server.registerTool("find_city", {
    description:
      "Find the cities a place name the person gave may mean, with their state, to set where they live or to offer them as choices. Pass a state or province when they named one.",
    inputSchema: FindCityInputSchema,
    outputSchema: FindCityOutputSchema,
    annotations: { readOnlyHint: true },
  }, async (input) =>
    sized(log, "find_city", async () =>
    {
      const found = await regions.searchCities(RegionCityQuerySchema.parse({
        city: input.city,
        ...(input.subdivision == null ? {} : { subdivision: input.subdivision }),
        ...(input.country == null ? {} : { country: input.country }),
      }));
      const cities = found.slice(0, maximumFoundCities);
      const countryNotRecognized = found.length === 0 && input.country != null
        && !await regions.isCountryKnown(input.country);
      const answer: FindCityOutput = {
        cities,
        choiceOptions: cities.map(cityOption),
        narrowFirst: found.length > maximumFoundCities,
        ...(countryNotRecognized ? { countryNotRecognized: true } : {}),
      };
      return answer;
    }));
}
