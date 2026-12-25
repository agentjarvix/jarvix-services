import { OvertureImportError } from "@agentjarvix/sdk/overture";
import { decodeRegionBoundary, regionBoundaryContains } from "@agentjarvix/sdk/region-boundary";
import {
  type ProviderOrigin,
  type ProviderSource,
  type ProviderSourceContribution,
} from "../../domain/entities/provider/provider-facts.ts";
import { Provider } from "../../domain/entities/provider/provider.ts";
import type { CityRegion } from "../../domain/repositories/cities/i-cities.ts";
import type { OvertureBoundary, OverturePlace, OvertureTaxonomy } from "./overture-source-contract.ts";

/** Decode the verified, pinned Division boundary without interpreting it as provider coverage. */
export function overtureRegionBoundary(region: CityRegion, wkb: Uint8Array, digest: string): OvertureBoundary
{
  const geometry = decodeRegionBoundary(wkb);
  if (typeof geometry === "string") throw new OvertureImportError(`OVERTURE_BOUNDARY_${geometry}`);
  return {
    municipalityCode: region.municipalityCode,
    city: region.name,
    polygons: geometry.polygons,
    bbox: geometry.bbox,
    contentHash: digest,
  };
}

export function normalizeOvertureLocality(value: string): string
{
  return value.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase("pt-BR").trim();
}

export function insideOvertureBoundary(place: OverturePlace, boundary: OvertureBoundary): boolean
{
  return regionBoundaryContains(boundary, place.position);
}

/** Overture sends an empty string for a field it does not know; the canonical facts leave such a field out. */
function present(value: string | null | undefined): string | undefined
{
  return value === null || value === undefined || value.trim() === "" ? undefined : value;
}

export class OvertureMappingService
{
  contribution(
    place: OverturePlace,
    regionId: string | null,
    boundary: Pick<OvertureBoundary, "municipalityCode" | "countryCode">,
    taxonomy: OvertureTaxonomy,
    source: ProviderSource,
  ): ProviderSourceContribution
  {
    const origin: ProviderOrigin = { system: "OVERTURE", recordId: place.id };
    const contacts: NonNullable<ProviderSourceContribution["contactCandidates"]>[number][] = [];
    for (const phone of place.phones)
    {
      if (Provider.normalizePhone(phone, boundary.countryCode) !== null)
      {
        contacts.push({
          kind: "PHONE",
          value: phone,
          ...(boundary.countryCode === undefined ? {} : { countryCode: boundary.countryCode }),
          origin,
        });
      }
    }
    for (const email of place.emails.flatMap((value) => present(value) ?? []))
    {
      contacts.push({ kind: "EMAIL", value: email, origin });
    }
    const addresses = place.addresses.length === 0 ? [null] : place.addresses;
    return {
      identifiers: [{ system: "GERS", value: place.id }],
      sources: [source],
      names: place.names.flatMap((name) => present(name) ?? []).map((name, index) => ({
        value: name,
        kind: index === 0 ? "TRADE" : "ALIAS",
        origin,
      })),
      classifications: place.categoryCodes.flatMap((code) => present(code) ?? []).map((code) => ({
        system: "OVERTURE_TAXONOMY",
        code,
        ...(present(taxonomy.entries.find((entry) => entry.code === code)?.label) === undefined
          ? {}
          : { description: taxonomy.entries.find((entry) => entry.code === code)?.label }),
        origin,
      })),
      contactCandidates: contacts,
      links: place.links.filter((link) =>
      {
        try
        {
          const url = new URL(link);
          return url.protocol === "https:" || url.protocol === "http:";
        }
        catch
        {
          return false;
        }
      }).map((url) => ({ url, origin })),
      locations: addresses.map((address) =>
      {
        const freeform = present(address?.freeform);
        // Split only an explicit trailing street number. Keep units/freeform text intact.
        const parts = freeform?.match(/^(.*?)[,\s]+(\d+[A-Za-z]?)(?:,\s*(.+))?$/u);
        const country = present(address?.country);
        const city = present(address?.locality);
        const postalCode = present(address?.postcode);
        const street = parts === null || parts === undefined ? freeform : present(parts[1]);
        const number = present(parts?.[2]);
        const unit = present(parts?.[3]);
        return {
          origin,
          coordinates: { longitude: place.position[0], latitude: place.position[1] },
          ...(country === undefined ? {} : { countryCode: country }),
          ...(city === undefined ? {} : { city }),
          ...(postalCode === undefined ? {} : { postalCode }),
          ...(street === undefined ? {} : { street }),
          ...(number === undefined ? {} : { number }),
          ...(unit === undefined ? {} : { unit }),
          ...(regionId === null ? {} : { regionId }),
          ...(regionId === null || boundary.municipalityCode === null
            ? {}
            : { municipalityCode: boundary.municipalityCode, municipalityCodeSystem: "IBGE" }),
        };
      }),
      operatingStatuses: place.operatingStatus === null
        ? []
        : [{ system: "OVERTURE_OPERATION", code: place.operatingStatus, origin }],
    };
  }
}
