import { createHash } from "node:crypto";
import type { Provider } from "../../domain/entities/provider/provider.ts";
import { WebCandidateRefused } from "../../domain/exceptions/provider/web-candidate-refused.ts";
import type { ProviderHistoryScope } from "../../domain/repositories/provider/i-provider-history-repository.ts";
import type {
  IWebCandidates,
  KeptWebCandidate,
} from "../../domain/repositories/provider/i-web-candidates.ts";
import {
  type ProviderSourceRequest,
  ProviderSourceRequestSchema,
  type ProviderSourceWriter,
} from "./provider-write-contract.ts";

/** The source system of a Provider a run promoted from a web page; the page's address is its proof. */
export const webSourceSystem = "WEB";

/**
 * What the run adds to a promotion: the page and the telephone come from the kept candidate, never from here. A
 * category or a city the page's title and excerpt do not state is left out; the Provider is still written.
 */
export interface WebProviderPromotion
{
  readonly id: string;
  /** What kind of service the run read on the page. */
  readonly category?: string;
  /** The city the run read on the page, as the page writes it. */
  readonly city?: string;
}

/**
 * The run's word is written only when the page says it: the title or the excerpt contains it as written. This is
 * Jarvix's own check on what the model proposed (webProviderCandidates, `evidence.some((text) => text.includes(field))`,
 * web-provider-candidates.ts:27-31), with the same plain `includes` and no other normalization.
 */
function statedByPage(candidate: KeptWebCandidate, value: string | undefined): value is string
{
  return value !== undefined && [candidate.title, candidate.excerpt].some((text) => text.includes(value));
}

/** One page and one telephone are one source record, however many times they are promoted. */
export function webProviderWriteRequest(
  candidate: KeptWebCandidate,
  promotion: WebProviderPromotion,
): ProviderSourceRequest
{
  const recordId = createHash("sha256").update(JSON.stringify([candidate.url, candidate.phone])).digest(
    "hex",
  );
  const origin = { system: webSourceSystem, recordId };
  const identifier = { system: webSourceSystem, value: recordId };
  return ProviderSourceRequestSchema.parse({
    requestId: `web:${recordId}`,
    identifier,
    contribution: {
      identifiers: [identifier],
      sources: [{
        ...origin,
        observedAt: candidate.observedAt,
        assessedAt: candidate.observedAt,
        producerVersion: 1,
        presence: "PRESENT",
      }],
      names: [{ value: candidate.title, kind: "TRADE", origin }],
      ...(statedByPage(candidate, promotion.category)
        ? { classifications: [{ system: webSourceSystem, code: promotion.category, origin }] }
        : {}),
      contactCandidates: [{ kind: "PHONE", value: candidate.phone, origin }],
      links: [{ url: candidate.url, origin }],
      ...(statedByPage(candidate, promotion.city) ? { locations: [{ city: promotion.city, origin }] } : {}),
    },
  });
}

/** Turns a web page a search returned into a Provider of the catalog, through the writer every source uses. */
export class WebProviderPromoter
{
  constructor(
    private readonly candidates: IWebCandidates,
    private readonly writer: ProviderSourceWriter,
  )
  {}

  /** Refuses an id this tenant was never given or whose time has passed. Promoting again merges into the same Provider. */
  async promote(scope: ProviderHistoryScope, promotion: WebProviderPromotion): Promise<Provider>
  {
    const candidate = await this.candidates.take(scope, promotion.id);
    if (candidate === null) throw new WebCandidateRefused("UNKNOWN_OR_EXPIRED");
    const [written] = await this.writer.write([webProviderWriteRequest(candidate, promotion)]);
    if (written === undefined) throw new Error("Web Provider writer returned no result");
    if ("refusal" in written) throw new WebCandidateRefused(written.refusal.reason);
    return written.provider;
  }
}
