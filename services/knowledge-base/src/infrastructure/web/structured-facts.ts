import { z } from "zod";
import type { SourceLanguage } from "../../domain/entities/passage.ts";
import { attributeOf, childrenOf, elementOf, type HtmlParent, tagOf, textOfChild } from "./html-tree.ts";

/** The words of the lines a business's facts are written in: a search looks for the words of the question's language. */
interface FactLabels
{
  readonly telephone: string;
  readonly address: string;
  readonly hours: string;
  readonly priceRange: string;
  readonly price: string;
  readonly days: Readonly<Record<string, string>>;
}

const portuguese: FactLabels = {
  telephone: "Telefone",
  address: "Endereço",
  hours: "Horário de funcionamento",
  priceRange: "Faixa de preço",
  price: "Preço",
  days: {
    monday: "segunda",
    tuesday: "terça",
    wednesday: "quarta",
    thursday: "quinta",
    friday: "sexta",
    saturday: "sábado",
    sunday: "domingo",
  },
};

const english: FactLabels = {
  telephone: "Telephone",
  address: "Address",
  hours: "Opening hours",
  priceRange: "Price range",
  price: "Price",
  days: {
    monday: "Monday",
    tuesday: "Tuesday",
    wednesday: "Wednesday",
    thursday: "Thursday",
    friday: "Friday",
    saturday: "Saturday",
    sunday: "Sunday",
  },
};

/** The most nodes of a page's structured data that are read: a page does not need more to say who the business is. */
const mostNodes = 20;

const Text = z.string().trim().min(1).optional().catch(undefined);
const TextOrList = z.union([z.string(), z.array(z.string())]).optional().catch(undefined);

const AddressSchema = z.union([
  z.string(),
  z.looseObject({
    streetAddress: Text,
    addressLocality: Text,
    addressRegion: Text,
    postalCode: Text,
  }),
]).optional().catch(undefined);

const HoursSchema = z.looseObject({ dayOfWeek: TextOrList, opens: Text, closes: Text });

const OfferSchema = z.looseObject({
  name: Text,
  price: z.union([z.string(), z.number()]).optional().catch(undefined),
  priceCurrency: Text,
  itemOffered: z.looseObject({ name: Text }).optional().catch(undefined),
});

const NodeSchema = z.looseObject({
  name: Text,
  telephone: Text,
  address: AddressSchema,
  openingHours: TextOrList,
  openingHoursSpecification: z.union([HoursSchema, z.array(HoursSchema)]).optional().catch(undefined),
  priceRange: Text,
  offers: z.union([OfferSchema, z.array(OfferSchema)]).optional().catch(undefined),
});

type FactNode = z.infer<typeof NodeSchema>;

const GraphSchema = z.looseObject({ "@graph": z.array(z.unknown()).optional().catch(undefined) });

function listOf<Item extends object | string>(value: Item | Item[] | undefined): readonly Item[]
{
  if (value === undefined) return [];
  return value instanceof Array ? value : [value];
}

/** The nodes of one block of structured data: the block itself, its list, or the list it calls a graph. */
function nodesOf(data: unknown): readonly unknown[]
{
  if (Array.isArray(data)) return data.flatMap(nodesOf);
  const graph = GraphSchema.safeParse(data);
  return graph.success && graph.data["@graph"] !== undefined ? graph.data["@graph"].flatMap(nodesOf) : [data];
}

function dayName(day: string, labels: FactLabels): string
{
  const last = day.split("/").pop()?.toLowerCase() ?? day;
  return labels.days[last] ?? day;
}

function lines(node: FactNode, labels: FactLabels): readonly string[]
{
  const out: string[] = [];
  if (node.telephone !== undefined) out.push(`${labels.telephone}: ${node.telephone}`);
  const address = node.address;
  if (typeof address === "string") out.push(`${labels.address}: ${address}`);
  else if (address !== undefined)
  {
    const text = [address.streetAddress, address.addressLocality, address.addressRegion, address.postalCode]
      .filter((part) => part !== undefined).join(", ");
    if (text !== "") out.push(`${labels.address}: ${text}`);
  }
  for (const hours of listOf(node.openingHours)) out.push(`${labels.hours}: ${hours}`);
  for (const specification of listOf(node.openingHoursSpecification))
  {
    const days = listOf(specification.dayOfWeek).map((day) => dayName(day, labels)).join(", ");
    const when = specification.opens === undefined || specification.closes === undefined
      ? ""
      : `${specification.opens}–${specification.closes}`;
    const text = [days, when].filter((part) => part !== "").join(" ");
    if (text !== "") out.push(`${labels.hours}: ${text}`);
  }
  if (node.priceRange !== undefined) out.push(`${labels.priceRange}: ${node.priceRange}`);
  for (const offer of listOf(node.offers))
  {
    if (offer.price === undefined) continue;
    const name = offer.name ?? offer.itemOffered?.name ?? node.name;
    const price = [String(offer.price), offer.priceCurrency].filter((part) => part !== undefined).join(" ");
    out.push(`${labels.price}${name === undefined ? "" : ` (${name})`}: ${price}`);
  }
  return out;
}

function structuredBlocks(parent: HtmlParent, blocks: string[]): void
{
  for (const child of childrenOf(parent))
  {
    const element = elementOf(child);
    if (element === null) continue;
    if (tagOf(element) === "script" && attributeOf(element, "type")?.toLowerCase() === "application/ld+json")
    {
      blocks.push(childrenOf(element).map((inside) => textOfChild(inside) ?? "").join(""));
    }
    else structuredBlocks(element, blocks);
  }
}

/**
 * The facts a page gives in its structured data (the hours, the phone, the address and the prices of a business or a
 * product), as short lines in the language of the source. Only the fields it knows are read; the data is parsed and never
 * run, and what is not understood is left out. Null when the page gives none.
 */
export function factsOf(document: HtmlParent, language: SourceLanguage): string | null
{
  const labels = language === "portuguese" ? portuguese : english;
  const blocks: string[] = [];
  structuredBlocks(document, blocks);
  const groups: string[] = [];
  let nodes = 0;
  for (const block of blocks)
  {
    let data: unknown;
    try
    {
      data = JSON.parse(block);
    }
    catch
    {
      continue;
    }
    for (const candidate of nodesOf(data))
    {
      if (nodes >= mostNodes) break;
      const parsed = NodeSchema.safeParse(candidate);
      if (!parsed.success) continue;
      const found = lines(parsed.data, labels);
      if (found.length === 0) continue;
      nodes += 1;
      groups.push([...(parsed.data.name === undefined ? [] : [parsed.data.name]), ...found].join("\n"));
    }
  }
  const unique = [...new Set(groups)];
  return unique.length === 0 ? null : unique.join("\n\n");
}
