import { findPhoneNumbersInText, isSupportedCountry, parsePhoneNumberFromString } from "libphonenumber-js";
import { z } from "zod";
import { ProviderSourceRefusal } from "../../exceptions/provider/provider-source-refusal.ts";
import { ProviderStorageError } from "../../exceptions/provider/provider-storage-error.ts";
import {
  type ProviderIdentifier,
  ProviderIdentifierSchema,
  type ProviderOrigin,
  type ProviderSource,
  type ProviderSourceContribution,
  ProviderSourceContributionSchema,
  validateProviderSourceContribution,
} from "./provider-facts.ts";

type ProviderState = z.infer<typeof Provider.schema>;

type ProviderFactField = Exclude<keyof ProviderSourceContribution, "sources" | "identifiers">;

type ProviderFact = NonNullable<Provider[ProviderFactField]>[number];

type ProviderFactEntry = readonly [ProviderFactField, readonly ProviderFact[] | undefined];

const providerFactFields: readonly ProviderFactField[] = [
  "names",
  "descriptions",
  "classifications",
  "services",
  "contactCandidates",
  "links",
  "locations",
  "serviceAreas",
  "operatingStatuses",
  "operatingHours",
  "communityRecommendations",
];

function sameOrigin(first: ProviderOrigin, second: ProviderOrigin): boolean
{
  return first.system === second.system && first.recordId === second.recordId;
}

function mergeFacts(
  current: readonly ProviderFact[] | undefined,
  incoming: readonly ProviderFact[] | undefined,
  source: ProviderSource,
): readonly ProviderFact[] | undefined
{
  if (incoming === undefined || source.presence === "ABSENT") return current;
  return [...(current ?? []).filter((fact) => !sameOrigin(fact.origin, source)), ...incoming];
}

type SourceSemantics = Omit<ProviderSource, "observedAt" | "assessedAt" | "presence">;

function sourceSemantics(source: ProviderSource): SourceSemantics
{
  const { observedAt: _observedAt, assessedAt: _assessedAt, presence: _presence, ...semantics } = source;
  return semantics;
}

function sameFacts(
  first: readonly ProviderFact[] | undefined,
  second: readonly ProviderFact[] | undefined,
): boolean
{
  return JSON.stringify((first ?? []).map((fact) => JSON.stringify(fact)).sort())
    === JSON.stringify((second ?? []).map((fact) => JSON.stringify(fact)).sort());
}

/** A Provider owns its identity, lifecycle and attributable source facts. */
export class Provider implements ProviderState
{
  static readonly schema = z.strictObject({
    providerId: z.uuidv7(),
    createdAt: z.iso.datetime({ offset: true }),
    updatedAt: z.iso.datetime({ offset: true }),
    deletedAt: z.iso.datetime({ offset: true }).optional(),
    ...ProviderSourceContributionSchema.shape,
  }).superRefine((provider, context) =>
  {
    validateProviderSourceContribution(provider, context);
    if (Date.parse(provider.updatedAt) < Date.parse(provider.createdAt))
    {
      context.addIssue({ code: "custom", path: ["updatedAt"], message: "Update precedes creation." });
    }
  });

  declare readonly sources: ProviderState["sources"];
  declare readonly providerId: ProviderState["providerId"];
  declare readonly createdAt: ProviderState["createdAt"];
  declare readonly updatedAt: ProviderState["updatedAt"];
  declare readonly identifiers?: ProviderState["identifiers"];
  declare readonly names?: ProviderState["names"];
  declare readonly descriptions?: ProviderState["descriptions"];
  declare readonly classifications?: ProviderState["classifications"];
  declare readonly services?: ProviderState["services"];
  declare readonly contactCandidates?: ProviderState["contactCandidates"];
  declare readonly links?: ProviderState["links"];
  declare readonly locations?: ProviderState["locations"];
  declare readonly serviceAreas?: ProviderState["serviceAreas"];
  declare readonly operatingStatuses?: ProviderState["operatingStatuses"];
  declare readonly operatingHours?: ProviderState["operatingHours"];
  declare readonly communityRecommendations?: ProviderState["communityRecommendations"];
  declare readonly deletedAt?: ProviderState["deletedAt"];

  toJSON(): ProviderState
  {
    return Provider.schema.parse(this);
  }

  constructor(state: ProviderState)
  {
    Object.assign(this, Provider.schema.parse(state));
    Object.freeze(this);
  }

  static parse(value: unknown): Provider
  {
    return new Provider(Provider.schema.parse(value));
  }

  static fromSource(
    contribution: ProviderSourceContribution,
    identifier: ProviderIdentifier,
    providerId: string,
    recordedAt: string,
  ): Provider
  {
    return Provider.mergeSource(null, contribution, identifier, providerId, recordedAt);
  }

  withSource(
    contribution: ProviderSourceContribution,
    identifier: ProviderIdentifier,
    recordedAt: string,
  ): Provider
  {
    return Provider.mergeSource(this, contribution, identifier, this.providerId, recordedAt);
  }

  /**
   * The telephone numbers a text writes, normalized and without repeats, in the order the text writes them. A number
   * written without its country code belongs to the given country; without a country, only a number written in
   * international form is kept.
   */
  static telephonesIn(text: string, countryCode?: string): readonly string[]
  {
    const defaultCountry = countryCode !== undefined && isSupportedCountry(countryCode)
      ? countryCode
      : undefined;
    const telephones = findPhoneNumbersInText(text, defaultCountry === undefined ? {} : { defaultCountry })
      .flatMap(({ number }) =>
      {
        const telephone = Provider.normalizePhone(number.number);
        return telephone === null ? [] : [telephone];
      });
    return [...new Set(telephones)];
  }

  /** Canonical comparison identity, not phone ownership or WhatsApp verification. */
  static normalizePhone(value: string, countryCode?: string): string | null
  {
    const compact = value.trim().replace(/[\s().-]/gu, "");
    if (!/^\+?\d+$/u.test(compact)) return null;
    let international: string | undefined = compact;
    if (!compact.startsWith("+"))
    {
      if (countryCode === undefined || !isSupportedCountry(countryCode)) return null;
      const phone = parsePhoneNumberFromString(compact, { defaultCountry: countryCode, extract: false });
      international = phone?.isPossible() === true ? phone.number : undefined;
    }
    if (international === undefined || !/^\+[1-9]\d{1,14}$/u.test(international)) return null;
    if (international.length < 9 && parsePhoneNumberFromString(international)?.isPossible() !== true)
    {
      return null;
    }
    if (!international.startsWith("+55")) return international;
    const brazilian = /^\+55([1-9]\d)([2-9]\d{7}|9\d{8})$/u.exec(international);
    if (brazilian === null) return null;
    const subscriber = brazilian[2];
    if (subscriber === undefined) return null;
    return subscriber.length === 8 && /^[689]/u.test(subscriber)
      ? `+55${brazilian[1]}9${subscriber}`
      : international;
  }

  /** A verification applies only to the selected normalized address. */
  hasVerifiedWhatsAppAddress(value: string, countryCode?: string): boolean
  {
    const address = Provider.normalizePhone(value, countryCode) ?? value.trim();
    const answers = (this.contactCandidates ?? []).flatMap((contact) =>
      contact.kind !== "EMAIL"
        && (Provider.normalizePhone(contact.value, contact.countryCode) ?? contact.value.trim()) === address
        ? contact.channelVerifications ?? []
        : []
    );
    const latest = Math.max(...answers.map((answer) => Date.parse(answer.verifiedAt)));
    const current = answers.filter((answer) => Date.parse(answer.verifiedAt) === latest);
    return current.length > 0 && current.every((answer) => answer.result === "REGISTERED");
  }

  static phoneKeys(contribution: ProviderSourceContribution): readonly string[]
  {
    return [
      ...new Set((contribution.contactCandidates ?? []).flatMap((contact) =>
      {
        const phone = contact.kind === "EMAIL"
          ? null
          : Provider.normalizePhone(contact.value, contact.countryCode);
        return phone === null ? [] : [phone];
      })),
    ].sort();
  }

  get phoneKeys(): readonly string[]
  {
    return Provider.phoneKeys(this);
  }

  static normalizeIdentifier(identifier: ProviderIdentifier): ProviderIdentifier
  {
    return ProviderIdentifierSchema.parse({
      system: identifier.system.trim(),
      value: identifier.value.trim(),
    });
  }

  private static mergeSource(
    current: Provider | null,
    contribution: ProviderSourceContribution,
    identifier: ProviderIdentifier,
    providerId: string,
    recordedAt: string,
  ): Provider
  {
    if (
      "providerId" in contribution || "createdAt" in contribution || "updatedAt" in contribution
      || "deletedAt" in contribution
    )
    {
      throw new ProviderStorageError(
        "Provider identity and lifecycle metadata cannot be supplied by a source",
      );
    }
    // Validate through the owning contract with the actual, durably allocated identity.
    const validation = Provider.schema.safeParse({
      ...contribution,
      providerId,
      createdAt: recordedAt,
      updatedAt: recordedAt,
    });
    if (!validation.success)
    {
      throw new ProviderStorageError("Provider source contribution violates the canonical contract");
    }
    const incoming = validation.data;
    if (current === null && Provider.phoneKeys(incoming).length === 0)
    {
      throw new ProviderSourceRefusal("NO_USABLE_PHONE", Provider.normalizeIdentifier(identifier));
    }
    if (incoming.sources.length !== 1)
    {
      throw new ProviderStorageError("A Provider contribution must belong to exactly one source record");
    }
    const source = incoming.sources[0];
    if (source === undefined)
    {
      throw new ProviderStorageError("Provider contribution has no source assessment");
    }
    const identifiers = new Map<string, ProviderIdentifier>();
    for (const entry of [...(current?.identifiers ?? []), identifier, ...(incoming.identifiers ?? [])])
    {
      const normalized = Provider.normalizeIdentifier(entry);
      identifiers.set(JSON.stringify([normalized.system, normalized.value]), normalized);
    }
    const facts = Object.fromEntries<unknown>(
      providerFactFields.map((field): ProviderFactEntry => [
        field,
        mergeFacts(current?.[field], incoming[field], source),
      ]).filter(([, value]) => value !== undefined),
    );
    const previousSource = current?.sources.find((entry) => sameOrigin(entry, source));
    if (
      current !== null && previousSource !== undefined
      && source.contentHash !== undefined && source.sourceRelease !== undefined
      && JSON.stringify(sourceSemantics(previousSource)) === JSON.stringify(sourceSemantics(source))
      && JSON.stringify(current.identifiers ?? []) === JSON.stringify([...identifiers.values()])
      && providerFactFields.every((field) =>
        sameFacts(current[field], mergeFacts(current[field], incoming[field], source))
      )
    ) return current;
    return new Provider({
      ...current?.toJSON(),
      ...facts,
      providerId,
      createdAt: current?.createdAt ?? recordedAt,
      updatedAt: current !== null && Date.parse(current.updatedAt) > Date.parse(recordedAt)
        ? current.updatedAt
        : recordedAt,
      identifiers: [...identifiers.values()],
      sources: [...(current?.sources ?? []).filter((entry) => !sameOrigin(entry, source)), source],
    });
  }
}
