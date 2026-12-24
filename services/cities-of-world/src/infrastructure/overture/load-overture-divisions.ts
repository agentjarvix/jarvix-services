import type { OvertureIbgeBridge } from "../../application/overture/overture-divisions-contract.ts";
import type {
  OvertureCityReference,
  OvertureRegionLoadResult,
  PostgreSqlRegions,
} from "../postgresql/catalog/postgresql-regions.ts";
import { collectOvertureCityReferences } from "./divisions-extract.ts";
import type { OvertureDivisionsSource } from "./overture-divisions-source.ts";
import { verifiedMunicipalityCodes } from "./overture-ibge-bridge.ts";

export async function loadOvertureDivisions(
  regions: PostgreSqlRegions,
  source: Pick<OvertureDivisionsSource, "divisionRows" | "divisionLandAreas">,
  release: string,
  bridge: OvertureIbgeBridge,
  signal: AbortSignal,
): Promise<OvertureRegionLoadResult>
{
  signal.throwIfAborted();
  const verifiedCodes = verifiedMunicipalityCodes(bridge);
  const references = await collectOvertureCityReferences(source.divisionRows(release, signal));
  const cities = references.map((reference): OvertureCityReference =>
  {
    const { identity: _identity, ...city } = reference;
    return { ...city, municipalityCodes: verifiedCodes(reference) };
  });
  return regions.reconcileOvertureCities(
    { release, bridgeDigest: bridge.digest, signal },
    cities,
    source.divisionLandAreas(release, signal),
  );
}
