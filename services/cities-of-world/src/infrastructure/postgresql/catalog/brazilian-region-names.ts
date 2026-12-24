/** Official UF names and abbreviations from https://servicodados.ibge.gov.br/api/v1/localidades/estados. */
const BrazilianSubdivisionNames = [
  ["RO", "Rondônia"],
  ["AC", "Acre"],
  ["AM", "Amazonas"],
  ["RR", "Roraima"],
  ["PA", "Pará"],
  ["AP", "Amapá"],
  ["TO", "Tocantins"],
  ["MA", "Maranhão"],
  ["PI", "Piauí"],
  ["CE", "Ceará"],
  ["RN", "Rio Grande do Norte"],
  ["PB", "Paraíba"],
  ["PE", "Pernambuco"],
  ["AL", "Alagoas"],
  ["SE", "Sergipe"],
  ["BA", "Bahia"],
  ["MG", "Minas Gerais"],
  ["ES", "Espírito Santo"],
  ["RJ", "Rio de Janeiro"],
  ["SP", "São Paulo"],
  ["PR", "Paraná"],
  ["SC", "Santa Catarina"],
  ["RS", "Rio Grande do Sul"],
  ["MS", "Mato Grosso do Sul"],
  ["MT", "Mato Grosso"],
  ["GO", "Goiás"],
  ["DF", "Distrito Federal"],
] as const;

export const BrazilianCountryNames = ["Brasil", "Brazil"] as const;

export function normalizeRegionName(value: string): string
{
  return value.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase("pt-BR").trim();
}

const normalizedBrazilianSubdivisions = BrazilianSubdivisionNames.map((names) =>
  names.map(normalizeRegionName)
);

export function brazilianSubdivisionNames(value: string): readonly string[] | undefined
{
  return normalizedBrazilianSubdivisions.find((names) => names.includes(value));
}
