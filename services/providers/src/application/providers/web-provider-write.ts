import { createHash } from "node:crypto";
import { type ProviderSourceRequest, ProviderSourceRequestSchema } from "./provider-write-contract.ts";

/** The source system of a Provider a search found on a web page; the page's address is its proof. */
export const webSourceSystem = "WEB_SEARCH";

/** What the search read of one page and one telephone, with the city the page itself states. */
export interface WebProviderPage
{
  readonly url: string;
  readonly phone: string;
  readonly title: string;
  /** The city the page states, one of the cities the search covers. */
  readonly city: string;
  /** What the page says it offers: the excerpt the search returned. */
  readonly description: string;
  /** When the search read the page. */
  readonly observedAt: string;
}

/** One page and one telephone are one source record, however many times a search finds them. */
export function webRecordId(url: string, phone: string): string
{
  return createHash("sha256").update(JSON.stringify([url, phone])).digest("hex");
}

/**
 * The Provider a web page makes in the catalog: its name, telephone, address and service description, and the city the
 * page states. The telephone is the identity, so a telephone already in the catalog adds the page to that Provider.
 */
export function webProviderWriteRequest(page: WebProviderPage): ProviderSourceRequest
{
  const recordId = webRecordId(page.url, page.phone);
  const origin = { system: webSourceSystem, recordId };
  const identifier = { system: webSourceSystem, value: recordId };
  return ProviderSourceRequestSchema.parse({
    requestId: `web:${recordId}`,
    identifier,
    contribution: {
      identifiers: [identifier],
      sources: [{
        ...origin,
        observedAt: page.observedAt,
        assessedAt: page.observedAt,
        producerVersion: 1,
        presence: "PRESENT",
      }],
      names: [{ value: page.title, kind: "TRADE", origin }],
      descriptions: [{ value: page.description, origin }],
      contactCandidates: [{ kind: "PHONE", value: page.phone, origin }],
      links: [{ url: page.url, origin }],
      locations: [{ city: page.city, origin }],
    },
  });
}
