import { normalizeRegionName } from "./brazilian-region-names.ts";

const nameLanguages = ["pt", "en", "es"] as const;
const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

/** Every normalized country name, in the languages a person may use, with the codes that carry it. */
function codesByName(): ReadonlyMap<string, readonly string[]>
{
  const byName = new Map<string, string[]>();
  const displays = nameLanguages.map((language) =>
    new Intl.DisplayNames([language], { type: "region", fallback: "none" })
  );
  for (const first of letters)
  {
    for (const second of letters)
    {
      const code = first + second;
      for (const display of displays)
      {
        const name = display.of(code);
        if (name === undefined) continue;
        const key = normalizeRegionName(name);
        const codes = byName.get(key) ?? [];
        if (!codes.includes(code)) codes.push(code);
        byName.set(key, codes);
      }
    }
  }
  return byName;
}

let names: ReadonlyMap<string, readonly string[]> | undefined;

/**
 * The country codes a typed text may mean: the code itself when it has two letters, and the codes of the countries
 * that the text names in Portuguese, English or Spanish.
 */
export function countryCodesNamed(value: string): readonly string[]
{
  names ??= codesByName();
  const text = value.trim();
  const codes = /^[A-Za-z]{2}$/u.test(text) ? [text.toUpperCase()] : [];
  for (const code of names.get(normalizeRegionName(text)) ?? [])
  {
    if (!codes.includes(code)) codes.push(code);
  }
  return codes;
}
