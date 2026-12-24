import { OvertureImportError } from "../../application/overture/overture-reader-contract.ts";

export type OverturePosition = readonly [number, number];

function isObject(value: unknown): value is Record<string, unknown>
{
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function objectValue(value: unknown): Record<string, unknown>
{
  if (!isObject(value)) throw new OvertureImportError("OVERTURE_OBJECT_INVALID");
  return value;
}

export function listValue(value: unknown): readonly unknown[]
{
  if (!Array.isArray(value)) throw new OvertureImportError("OVERTURE_LIST_INVALID");
  return value;
}

export function textValue(value: unknown): string
{
  if (typeof value !== "string" || value.trim() === "")
  {
    throw new OvertureImportError("OVERTURE_TEXT_INVALID");
  }
  return value;
}

export function nullableText(value: unknown): string | null
{
  return value === undefined || value === null || (typeof value === "string" && value.trim() === "")
    ? null
    : textValue(value);
}

export function numberValue(value: unknown): number
{
  if (typeof value !== "number" || !Number.isFinite(value))
  {
    throw new OvertureImportError("OVERTURE_NUMBER_INVALID");
  }
  return value;
}

export function positionValue(value: unknown): OverturePosition
{
  const pair = listValue(value);
  const longitude = numberValue(pair[0]);
  const latitude = numberValue(pair[1]);
  if (pair.length !== 2 || longitude < -180 || longitude > 180 || latitude < -90 || latitude > 90)
  {
    throw new OvertureImportError("OVERTURE_POINT_INVALID");
  }
  return [longitude, latitude];
}
