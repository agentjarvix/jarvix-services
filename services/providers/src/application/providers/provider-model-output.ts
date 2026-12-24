import type { z } from "zod";
import { ProviderSearchResultSchema } from "../../domain/repositories/provider/provider-operations.ts";
import { neighboringCitiesQuestionApplies } from "./neighboring-cities.ts";
import { providerSearchReferences, searchProviderReference } from "./provider-search-references.ts";

type ProviderSearchEvidence = z.infer<typeof ProviderSearchResultSchema>;
type ProviderSearchHit = ProviderSearchEvidence["hits"][number];
type ProviderContactCandidate = NonNullable<ProviderSearchHit["provider"]["contactCandidates"]>[number];
type ProviderClassification = NonNullable<ProviderSearchHit["provider"]["classifications"]>[number];
type ProviderWhatsAppStatus = "REGISTERED" | "UNREGISTERED" | "UNVERIFIED";

/** The latest WhatsApp answer for one contact; a contact nobody checked is unverified. */
function whatsAppStatus(contact: ProviderContactCandidate): ProviderWhatsAppStatus
{
  // WhatsApp is the only verified channel.
  const answers = contact.channelVerifications ?? [];
  if (answers.length === 0) return "UNVERIFIED";
  const latest = Math.max(...answers.map((answer) => Date.parse(answer.verifiedAt)));
  return answers.filter((answer) => Date.parse(answer.verifiedAt) === latest).every((answer) =>
      answer.result === "REGISTERED"
    )
    ? "REGISTERED"
    : "UNREGISTERED";
}

/** The key a classification has in the shared description table. */
function classificationKey(classification: ProviderClassification): string
{
  return `${classification.system}:${classification.code}`;
}

/**
 * The classifications the model reads for one hit: those the catalog search matched and the first one, which for a
 * CNPJ record is the principal activity.
 */
function modelClassifications(hit: ProviderSearchHit): ProviderClassification[]
{
  const classifications = hit.provider.classifications ?? [];
  const matched = new Set(
    hit.matches.filter((match) => match.field === "classifications").map((match) => match.index),
  );
  return classifications.filter((_, index) => index === 0 || matched.has(index));
}

/** The facts of one hit the model reasons from, in the hit order and contact positions code resolves. */
function modelHit(hit: ProviderSearchHit, providerReference: string)
{
  const provider = hit.provider;
  const names = provider.names ?? [];
  const name = (names.find((entry) => entry.kind === "TRADE") ?? names[0])?.value;
  const location = provider.locations?.[0];
  const place = hit.evidence?.find((entry) => entry.source === "GOOGLE_PLACES")?.place;
  const web = hit.evidence?.find((entry) => entry.source === "WEB_SEARCH");
  // Each classification by system and code; its description is in the result's shared table.
  const classifications = [
    ...new Map(
      modelClassifications(hit).map((classification) =>
        [classificationKey(classification), [classification.system, classification.code]] as const
      ),
    ).values(),
  ];
  return {
    providerReference,
    // Ready to copy into a contact input, never built by the model.
    contactReference: `provider:${hit.provider.providerId}`,
    // The service keeps no retained references between calls, so a later call names the Provider by its id.
    providerId: provider.providerId,
    ...(name === undefined ? {} : { name }),
    ...(classifications.length === 0 ? {} : { classifications }),
    ...(location?.city === undefined ? {} : { city: location.city }),
    ...(location?.neighborhood === undefined ? {} : { neighborhood: location.neighborhood }),
    ...(place?.rating === undefined ? {} : { rating: place.rating }),
    ...(place?.userRatingCount === undefined ? {} : { userRatingCount: place.userRatingCount }),
    // Contact values never reach the model: code inserts an authorized value through the contactReference of the hit.
    contacts: (provider.contactCandidates ?? []).map((contact, index) => ({
      index,
      kind: contact.kind,
      whatsapp: whatsAppStatus(contact),
    })),
    uncertainties: hit.uncertainties,
    ...(hit.contactHistory === undefined ? {} : { contactHistory: hit.contactHistory }),
    ...(web === undefined ? {} : { serviceDescription: web.serviceDescription }),
  };
}

/** Model-only representation: the facts the model chooses Providers from, every hit in its search order. */
export function providerSearchModelOutput(value: ProviderSearchEvidence)
{
  const result = ProviderSearchResultSchema.parse(value);
  // The model names each Provider by its stable search reference, never by an ID it would have to copy.
  const references = providerSearchReferences([result]);
  // A description repeated across hits is written once, keyed by system:code in first-seen order, for the
  // classifications the hits show.
  const descriptions = new Map<string, string>();
  for (const classification of result.hits.flatMap(modelClassifications))
  {
    const key = classificationKey(classification);
    if (classification.description !== undefined && !descriptions.has(key))
    {
      descriptions.set(key, classification.description);
    }
  }
  return {
    status: result.status,
    reason: result.reason,
    neighboringCitiesQuestionApplies: neighboringCitiesQuestionApplies(result),
    location: result.location === null
      ? null
      : {
        city: result.location.city,
        ...(result.location.neighborhood === undefined ? {} : { neighborhood: result.location.neighborhood }),
        // A search that included neighbors names them; [] means the city has no known boundary to broaden from.
        ...(result.location.neighboringCities === undefined
          ? {}
          : { neighboringCities: result.location.neighboringCities.map((neighbor) => neighbor.city) }),
      },
    ...(result.sources === undefined ? {} : { sources: result.sources }),
    classificationDescriptions: Object.fromEntries(descriptions),
    hits: result.hits.map((hit) =>
      modelHit(hit, searchProviderReference(references, hit.provider.providerId) ?? hit.provider.providerId)
    ),
  };
}
