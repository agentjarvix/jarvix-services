import { z } from "zod";

const StateSchema = z.object({ sigla: z.string().regex(/^[A-Z]{2}$/u) });
const MunicipalitySchema = z.object({
  id: z.int().min(1000000).max(9999999),
  microrregiao: z.object({ mesorregiao: z.object({ UF: StateSchema }) }).nullable(),
  "regiao-imediata": z.object({ "regiao-intermediaria": z.object({ UF: StateSchema }) }).nullable(),
});
const MunicipalitiesSchema = z.array(MunicipalitySchema).nonempty();

export async function readIbgeMunicipalities(fetchRequest: typeof fetch = fetch, signal?: AbortSignal)
{
  const response = await fetchRequest("https://servicodados.ibge.gov.br/api/v1/localidades/municipios", {
    signal: signal ?? null,
  });
  if (!response.ok) throw new Error(`IBGE municipalities request failed: ${String(response.status)}`);
  return MunicipalitiesSchema.parse(await response.json()).map((municipality) =>
  {
    const state = municipality.microrregiao?.mesorregiao.UF
      ?? municipality["regiao-imediata"]?.["regiao-intermediaria"].UF;
    if (state === undefined) throw new Error(`IBGE municipality ${String(municipality.id)} has no state`);
    return {
      code: String(municipality.id),
      stateAbbreviation: state.sigla,
    };
  });
}
