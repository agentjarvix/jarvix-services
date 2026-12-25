import {
  listValue,
  nullableText,
  numberValue,
  objectValue,
  OvertureImportError,
  positionValue,
  textValue,
} from "@agentjarvix/sdk/overture";
import { createHash } from "node:crypto";
import {
  type OvertureAddress,
  type OverturePlace,
} from "../../application/overture/overture-source-contract.ts";

export function stringsValue(value: unknown): readonly string[]
{
  return value === undefined || value === null
    ? []
    : listValue(value).flatMap((entry) =>
      typeof entry === "string" && entry.trim() === "" ? [] : [textValue(entry)]
    );
}

export function valueHash(value: unknown): string
{
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function parseOverturePlace(value: unknown): OverturePlace
{
  const record = objectValue(value);
  const geometry = objectValue(record["geometry"]);
  if (geometry["type"] !== "Point") throw new OvertureImportError("OVERTURE_GEOMETRY_UNSUPPORTED");
  const names = record["names"] === null || record["names"] === undefined ? {} : objectValue(record["names"]);
  const primaryName = nullableText(names["primary"]);
  const common = names["common"] === undefined || names["common"] === null
    ? {}
    : objectValue(names["common"]);
  const taxonomy = record["taxonomy"] === null || record["taxonomy"] === undefined
    ? {}
    : objectValue(record["taxonomy"]);
  const addresses = record["addresses"] === undefined || record["addresses"] === null
    ? []
    : listValue(record["addresses"]);
  const confidence = record["confidence"] === undefined || record["confidence"] === null
    ? null
    : numberValue(record["confidence"]);
  if (confidence !== null && (confidence < 0 || confidence > 1))
  {
    throw new OvertureImportError("OVERTURE_CONFIDENCE_INVALID");
  }
  return {
    id: textValue(record["id"]),
    position: positionValue(geometry["coordinates"]),
    names: [
      ...new Set([...(primaryName === null ? [] : [primaryName]), ...Object.values(common).map(textValue)]),
    ],
    categoryCodes: [
      ...new Set([
        ...(nullableText(taxonomy["primary"]) === null ? [] : [textValue(taxonomy["primary"])]),
        ...stringsValue(taxonomy["hierarchy"]),
        ...stringsValue(taxonomy["alternates"]),
      ]),
    ],
    phones: stringsValue(record["phones"]),
    emails: stringsValue(record["emails"]),
    links: [...new Set([...stringsValue(record["websites"]), ...stringsValue(record["socials"])])],
    addresses: addresses.map((entry): OvertureAddress =>
    {
      const address = objectValue(entry);
      return {
        freeform: nullableText(address["freeform"]),
        locality: nullableText(address["locality"]),
        postcode: nullableText(address["postcode"]),
        region: nullableText(address["region"]),
        country: nullableText(address["country"]),
      };
    }),
    confidence,
    operatingStatus: nullableText(record["operating_status"]),
    contentHash: valueHash(record),
  };
}
