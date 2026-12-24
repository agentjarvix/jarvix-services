import { z } from "zod";
import { ProviderSearchCriteriaSchema } from "../../domain/repositories/provider/provider-operations.ts";
import type { ProviderSearchModelOutput } from "./provider-search.ts";

/** For whom a call is made, in the application's own ids: the service keys everything by application and tenant. */
export interface ProviderToolCaller
{
  readonly applicationId: string;
  readonly tenantId: string;
  readonly personId?: string;
  readonly groupId?: string;
}

const criteria = ProviderSearchCriteriaSchema.shape;

/** How the model reads the Provider search tool; copied from today's Jarvix, with the cities named by id. */
export const providerSearchToolDescription =
  "Discover candidate Providers in the current catalog and on the web. Reason from the resident's symptoms into relevant service terms and alternative source wording (Portuguese and English where useful); preserve diagnostic uncertainty. Exact diagnosis and repair details are not prerequisites when the initial service family and city suffice for discovery. Stored descriptions may contain only broad Portuguese or English categories: include concise service-family aliases in both languages, as well as specific hypotheses. Use excludedTerms for incompatible activities/settings supported by the actual context; business names go in preferredNames when the requested activity is known. Names, descriptions and classification descriptions are searchable; services contain IDs/status, not labels. The city is given by its cities-of-world id; give neighboringCityRegionIds only after the person agrees to search neighboring cities. Phone country and area code are clues, never a city. Never broaden a required location silently. Use the person's own preferences and history only through this service; exclusions override preferences. A hit is not confirmed capability, its city is not service-area proof, PHONE is not WhatsApp, and hit order and rating are not qualification. Each hit lists, as system and code, the classifications the catalog search matched and its first (principal) classification, each described once in classificationDescriptions under system:code. It lists its contacts by index, kind and WhatsApp status, never their value. neighboringCitiesQuestionApplies is true when this search completed locally and the person may be asked whether to search neighboring cities. neighboringCities lists the neighboring cities this search covered; an empty list means the city has no known boundary, so the search could not be broadened: tell the person so. webCandidates are pages the web returned that write a telephone, each with the id that promotes it; they are not Providers yet. Sources are for your reasoning only: never name a source to the person. Empty/limited discovery does not prove real-world absence. This read does not contact anyone.";

export const ProviderSearchToolInputSchema = z.strictObject({
  caseReference: z.string().trim().min(1).max(200).describe(
    "The application's own id of the Case this search is for: the history of its Cases ranks the Providers.",
  ),
  cityRegionId: z.uuidv7().describe("The city to search, by its cities-of-world id."),
  neighborhoodRegionId: z.uuidv7().nullable().optional().describe(
    "The neighborhood the person named inside that city, by its cities-of-world id.",
  ),
  neighboringCityRegionIds: z.array(z.uuidv7()).max(20).nullable().optional().describe(
    "Set only after the person agrees to search neighboring cities, in answer to a question asked by this Case's previous reply.",
  ),
  terms: criteria.terms.describe(
    "OR alternatives for service/activity wording. All words within one term must match one stored fact. Include short category aliases in Portuguese and English as well as specific repair phrases: sparse records may contain only a broad category. When the activity is known, do not mix company names into this OR; use preferredNames for business-name preference.",
  ),
  excludedTerms: criteria.excludedTerms.unwrap().nullable().optional().describe(
    "Incompatible activities or settings inferred from the actual requested context, including useful source-language variants. Apply these to prevent overlapping broad terms from retrieving an unrelated kind of service.",
  ),
  excludedNames: criteria.excludedNames.unwrap().nullable().optional(),
  preferredNames: criteria.preferredNames.unwrap().nullable().optional().describe(
    "Soft business-name or authorized prior-use preference; the requested activity must still match. Names here do not replace service/activity terms.",
  ),
  coverage: criteria.coverage.unwrap().nullable().optional(),
});
export type ProviderSearchToolInput = z.infer<typeof ProviderSearchToolInputSchema>;

export const SetProviderPreferenceToolInputSchema = z.strictObject({
  providerId: z.uuidv7().describe("The Provider's id, as a search hit shows it."),
  preference: z.enum(["PREFER", "AVOID"]).nullable().describe(
    "PREFER when the person wants the Provider ranked first among equals; AVOID when the Provider must never be offered; null to forget the preference.",
  ),
  target: z.enum(["PERSON", "GROUP"]).describe(
    "PERSON when the preference is the person's own; GROUP when the person states it for the Group this conversation is in. The Group is the conversation's, never named here.",
  ),
});
export type SetProviderPreferenceToolInput = z.infer<typeof SetProviderPreferenceToolInputSchema>;

export const setProviderPreferenceToolDescription =
  "Record that the person prefers or avoids one Provider, when they say so. An avoided Provider is never offered again; a preferred one ranks first among equals. It applies to the person or to one of their Groups, as they say, from any conversation.";

export const PromoteWebCandidateToolInputSchema = z.strictObject({
  id: z.uuid().describe("The id of a webCandidate a search of this call's tenant returned."),
  category: z.string().trim().min(1).max(160).nullable().optional().describe(
    "The kind of service the page states, as the page writes it; left out of the Provider when the page does not state it.",
  ),
  city: z.string().trim().min(1).max(120).nullable().optional().describe(
    "The city the page states, as the page writes it; left out of the Provider when the page does not state it.",
  ),
});
export type PromoteWebCandidateToolInput = z.infer<typeof PromoteWebCandidateToolInputSchema>;

export const promoteWebCandidateToolDescription =
  "Add a web page that a search returned to the catalog as a Provider, by its webCandidate id alone. The page, its telephone and its title come from what the search kept, never from this call; the category and the city are written only when the page states them. An unknown or expired id is refused. Promoting again changes nothing.";

export interface WebCandidatePromoted
{
  readonly providerId: string;
}

export const RecordChannelVerificationToolInputSchema = z.strictObject({
  providerId: z.uuidv7().describe("The Provider's id, as a search hit shows it."),
  contactIndex: z.int().nonnegative().describe(
    "The index of the telephone in this Provider's contacts, as the search result shows them.",
  ),
  result: z.enum(["REGISTERED", "UNREGISTERED", "INDETERMINATE"]).describe(
    "What the Channel answered when asked, without sending a message, whether the telephone is on WhatsApp.",
  ),
});
export type RecordChannelVerificationToolInput = z.infer<typeof RecordChannelVerificationToolInputSchema>;

export const recordChannelVerificationToolDescription =
  "Record what the Channel answered for one telephone of a Provider, so the answer serves every later search and Case. Ask the Channel first, without sending a message. REGISTERED or UNREGISTERED is recorded on the Provider; INDETERMINATE records nothing, so ask again later or try another candidate. An answer already on record is not written again.";

export interface ChannelVerificationRecorded
{
  readonly providerId: string;
  readonly contactIndex: number;
  readonly result: "REGISTERED" | "UNREGISTERED" | "INDETERMINATE";
  /** False when the answer changed nothing: indeterminate, or already the answer on record. */
  readonly recorded: boolean;
}

export interface ProviderPreferenceRecorded
{
  readonly recorded: "PREFER" | "AVOID" | null;
  readonly providerId: string;
}

/** What the MCP surface asks of the service's application. */
export interface IProviderTools
{
  search(caller: ProviderToolCaller, input: ProviderSearchToolInput): Promise<ProviderSearchModelOutput>;
  setPreference(
    caller: ProviderToolCaller,
    input: SetProviderPreferenceToolInput,
  ): Promise<ProviderPreferenceRecorded>;
  promoteWebCandidate(
    caller: ProviderToolCaller,
    input: PromoteWebCandidateToolInput,
  ): Promise<WebCandidatePromoted>;
  recordChannelVerification(
    caller: ProviderToolCaller,
    input: RecordChannelVerificationToolInput,
  ): Promise<ChannelVerificationRecorded>;
}

/** A call that cannot be answered as asked; the message says what to give, for the model to read. */
export class ProviderToolRefusal extends Error
{
  constructor(message: string, options?: ErrorOptions)
  {
    super(message, options);
    this.name = "ProviderToolRefusal";
  }
}
