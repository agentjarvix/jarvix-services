import { McpServer } from "@modelcontextprotocol/server";
import type { ICityBatches } from "../../domain/repositories/catalog/i-city-batches.ts";
import type { IRegionRepository } from "../../domain/repositories/catalog/i-region-repository.ts";
import { registerCityBatchTools } from "./city-batch-tools.ts";
import { registerCityLookupTools } from "./city-lookup-tools.ts";
import type { ResultLog } from "./tool-result-size.ts";

/** What the cities service's tools read, and where each result's size is logged. */
export interface CitiesMcpDependencies
{
  readonly batches: ICityBatches;
  readonly regions: Pick<IRegionRepository, "searchCities" | "isCountryKnown" | "readNeighboringCities">;
  readonly log: ResultLog;
}

/**
 * The tools offered to a run's model, at /mcp. The catalog belongs to no customer, so they answer the same to every
 * caller.
 */
export function createModelCitiesMcpServer(
  dependencies: Pick<CitiesMcpDependencies, "regions" | "log">,
): McpServer
{
  const server = new McpServer({ name: "cities-of-world", version: "0.1.0" });
  registerCityLookupTools(server, dependencies.regions, dependencies.log);
  return server;
}

/** The batch reads only the platforms call, at /mcp/platform, such as the providers service's. */
export function createPlatformCitiesMcpServer(dependencies: CitiesMcpDependencies): McpServer
{
  const server = new McpServer({ name: "cities-of-world", version: "0.1.0" });
  registerCityBatchTools(server, dependencies.batches, dependencies.regions, dependencies.log);
  return server;
}
