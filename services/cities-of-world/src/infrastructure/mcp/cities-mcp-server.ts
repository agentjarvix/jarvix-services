import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ICityBatches } from "../../domain/repositories/catalog/i-city-batches.ts";
import type { IRegionRepository } from "../../domain/repositories/catalog/i-region-repository.ts";
import { registerCityBatchTools } from "./city-batch-tools.ts";
import { registerCityLookupTools } from "./city-lookup-tools.ts";
import type { ResultLog } from "./tool-result-size.ts";

/** What the cities service's tools read, and where each result's size is logged. */
export interface CitiesMcpDependencies
{
  readonly batches: ICityBatches;
  readonly regions: Pick<IRegionRepository, "searchCities" | "readNeighboringCities">;
  readonly log: ResultLog;
}

/** The tools offered to one call. The catalog belongs to no tenant, so they answer the same to every caller. */
export function createCitiesMcpServer(dependencies: CitiesMcpDependencies): McpServer
{
  const server = new McpServer({ name: "cities-of-world", version: "0.1.0" });
  registerCityBatchTools(server, dependencies.batches, dependencies.regions, dependencies.log);
  registerCityLookupTools(server, dependencies.regions, dependencies.log);
  return server;
}
