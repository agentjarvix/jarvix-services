import { z } from "zod";

/** A source record, not a Provider identity. */
export const ProviderIdentifierSchema = z.strictObject({
  system: z.string().min(1),
  value: z.string().min(1),
});

export type ProviderIdentifier = z.infer<typeof ProviderIdentifierSchema>;

export const ProviderOriginSchema = z.strictObject({
  system: z.string().min(1),
  recordId: z.string().min(1),
});

export type ProviderOrigin = z.infer<typeof ProviderOriginSchema>;

/** A source's latest assessment. Absence preserves its last observed facts. */
export const ProviderSourceSchema = ProviderOriginSchema.extend({
  observedAt: z.iso.datetime({ offset: true }),
  assessedAt: z.iso.datetime({ offset: true }),
  producerVersion: z.int().positive(),
  sourceRelease: z.string().regex(/\S/u)
    .describe(
      "Opaque, nonblank publication identifier. Format validation and precedence belong to the source-specific consumer.",
    )
    .optional(),
  presence: z.enum(["PRESENT", "ABSENT"]),
  contentHash: z.string().min(1).optional(),
});

export type ProviderSource = z.infer<typeof ProviderSourceSchema>;

export const ProviderNameSchema = z.strictObject({
  value: z.string().min(1),
  kind: z.enum(["LEGAL", "TRADE", "ALIAS"]),
  origin: ProviderOriginSchema,
});

export const ProviderDescriptionSchema = z.strictObject({
  value: z.string().min(1),
  origin: ProviderOriginSchema,
});

export const ProviderClassificationSchema = z.strictObject({
  system: z.string().min(1),
  code: z.string().min(1),
  description: z.string().min(1).optional(),
  origin: ProviderOriginSchema,
});

export type ProviderClassification = z.infer<typeof ProviderClassificationSchema>;

export const ProviderServiceSchema = z.strictObject({
  serviceId: z.uuidv7(),
  status: z.enum(["DECLARED", "CONFIRMED"]),
  origin: ProviderOriginSchema,
  confirmedAt: z.iso.datetime({ offset: true }).optional(),
}).refine((service) => (service.status === "CONFIRMED") === (service.confirmedAt !== undefined), {
  error: "Confirmed capability requires its confirmation date; declared capability has none.",
});

export const ProviderChannelVerificationSchema = z.strictObject({
  channel: z.enum(["WHATSAPP"]),
  result: z.enum(["REGISTERED", "UNREGISTERED"]),
  verifiedAt: z.iso.datetime({ offset: true }),
});

export const ProviderContactCandidateSchema = z.strictObject({
  kind: z.enum(["PHONE", "EMAIL", "WHATSAPP"]),
  value: z.string().min(1),
  countryCode: z.string().regex(/^[A-Z]{2}$/u).optional(),
  origin: ProviderOriginSchema,
  channelVerifications: z.array(ProviderChannelVerificationSchema).optional(),
}).refine(
  (contact) =>
    (contact.channelVerifications?.length ?? 0) === 0
    || contact.origin.system === "PROVIDER_QUALIFICATION",
  { error: "Channel verification must belong to Provider qualification.", path: ["channelVerifications"] },
);

export const ProviderLinkSchema = z.strictObject({ url: z.url(), origin: ProviderOriginSchema });

export const ProviderCoordinatesSchema = z.strictObject({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
});

export const ProviderLocationSchema = z.strictObject({
  countryCode: z.string().min(1).optional(),
  stateCode: z.string().min(1).optional(),
  municipalityCode: z.string().min(1).optional(),
  municipalityCodeSystem: z.string().min(1).optional(),
  regionId: z.uuidv7().optional(),
  city: z.string().min(1).optional(),
  neighborhood: z.string().min(1).optional(),
  street: z.string().min(1).optional(),
  number: z.string().min(1).optional(),
  unit: z.string().min(1).optional(),
  postalCode: z.string().min(1).optional(),
  coordinates: ProviderCoordinatesSchema.optional(),
  origin: ProviderOriginSchema,
}).refine(
  (location) => (location.municipalityCode === undefined) === (location.municipalityCodeSystem === undefined),
  {
    error: "Municipality identifiers retain their code system.",
  },
);

export const ProviderServiceAreaSchema = z.strictObject({
  regionId: z.uuidv7().optional(),
  description: z.string().min(1).optional(),
  status: z.enum(["DECLARED", "CONFIRMED"]),
  origin: ProviderOriginSchema,
}).refine((area) => area.regionId !== undefined || area.description !== undefined, {
  error: "A service area needs a geographical reference.",
});

/**
 * Source-attributed status codes retain their system's meaning. CNPJ_REGISTRATION
 * describes registry standing, not evidence that the Provider is operating or available.
 */
export const ProviderOperatingStatusSchema = z.strictObject({
  system: z.string().min(1).describe(
    "Status vocabulary; registration and operational evidence must not be conflated.",
  ),
  code: z.string().min(1),
  description: z.string().min(1).optional(),
  origin: ProviderOriginSchema,
});

export const ProviderOperatingHoursSchema = z.strictObject({
  description: z.string().min(1),
  origin: ProviderOriginSchema,
});

export const ProviderCommunityRecommendationSchema = z.strictObject({
  origin: ProviderOriginSchema,
  forCount: z.int().nonnegative(),
  againstCount: z.int().nonnegative(),
  firstAt: z.iso.datetime({ offset: true }),
  lastAt: z.iso.datetime({ offset: true }),
});

const ProviderSourceContributionBaseSchema = z.strictObject({
  identifiers: z.array(ProviderIdentifierSchema).optional(),
  sources: z.array(ProviderSourceSchema).min(1),
  names: z.array(ProviderNameSchema).optional(),
  descriptions: z.array(ProviderDescriptionSchema).optional(),
  classifications: z.array(ProviderClassificationSchema).optional(),
  services: z.array(ProviderServiceSchema).optional(),
  contactCandidates: z.array(ProviderContactCandidateSchema).optional(),
  links: z.array(ProviderLinkSchema).optional(),
  locations: z.array(ProviderLocationSchema).optional(),
  serviceAreas: z.array(ProviderServiceAreaSchema).optional(),
  operatingStatuses: z.array(ProviderOperatingStatusSchema).optional(),
  operatingHours: z.array(ProviderOperatingHoursSchema).optional(),
  communityRecommendations: z.array(ProviderCommunityRecommendationSchema).optional(),
});

export type ProviderSourceContribution = z.infer<typeof ProviderSourceContributionBaseSchema>;

/** Shared source attribution invariants for incoming contributions and complete profiles. */
export function validateProviderSourceContribution(
  contribution: ProviderSourceContribution,
  context: z.RefinementCtx,
): void
{
  const sourceKeys = contribution.sources.map((source) => JSON.stringify([source.system, source.recordId]));
  if (new Set(sourceKeys).size !== sourceKeys.length)
  {
    context.addIssue({
      code: "custom",
      path: ["sources"],
      message: "A source record has one current assessment.",
    });
  }
  const identifierKeys =
    contribution.identifiers?.map((identifier) => JSON.stringify([identifier.system, identifier.value]))
      ?? [];
  if (new Set(identifierKeys).size !== identifierKeys.length)
  {
    context.addIssue({
      code: "custom",
      path: ["identifiers"],
      message: "Source identifiers are unique system/value pairs.",
    });
  }
  const facts = [
    ...(contribution.names ?? []),
    ...(contribution.descriptions ?? []),
    ...(contribution.classifications ?? []),
    ...(contribution.services ?? []),
    ...(contribution.contactCandidates ?? []),
    ...(contribution.links ?? []),
    ...(contribution.locations ?? []),
    ...(contribution.serviceAreas ?? []),
    ...(contribution.operatingStatuses ?? []),
    ...(contribution.operatingHours ?? []),
    ...(contribution.communityRecommendations ?? []),
  ];
  for (const fact of facts)
  {
    if (!sourceKeys.includes(JSON.stringify([fact.origin.system, fact.origin.recordId])))
    {
      context.addIssue({
        code: "custom",
        message: "Every profile fact references an attributable source assessment.",
      });
    }
  }
}

export const ProviderSourceContributionSchema = ProviderSourceContributionBaseSchema.superRefine(
  validateProviderSourceContribution,
);
