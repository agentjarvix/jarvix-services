import { z } from "zod";
import {
  ProviderIdentifierSchema,
  ProviderSourceContributionSchema,
} from "../../domain/entities/provider/provider-facts.ts";
import { Provider } from "../../domain/entities/provider/provider.ts";

export const ProviderSourceRequestSchema = z.strictObject({
  requestId: z.string().regex(/\S/u),
  identifier: ProviderIdentifierSchema,
  contribution: ProviderSourceContributionSchema,
});

export type ProviderSourceRequest = Readonly<z.infer<typeof ProviderSourceRequestSchema>>;

export const ProviderSourceRefusalResultSchema = z.strictObject({
  reason: z.enum(["NO_USABLE_PHONE", "PHONE_IDENTITY_CONFLICT"]),
  identifier: ProviderIdentifierSchema,
  retained: z.strictObject({
    providerId: Provider.schema.shape.providerId,
    providerSourceProjectionHash: z.string().regex(/^[a-f0-9]{64}$/u),
  }).optional(),
});

export type ProviderSourceRefusalResult = z.infer<typeof ProviderSourceRefusalResultSchema>;

export function compareSourceRefusals(
  first: z.infer<typeof ProviderSourceRefusalResultSchema>,
  second: z.infer<typeof ProviderSourceRefusalResultSchema>,
): number
{
  const firstIdentity = JSON.stringify([first.identifier.system, first.identifier.value]);
  const secondIdentity = JSON.stringify([second.identifier.system, second.identifier.value]);
  return firstIdentity < secondIdentity ? -1 : firstIdentity > secondIdentity ? 1 : 0;
}

export const ProviderSourceResultSchema = z.union([
  z.strictObject({ provider: Provider.schema }),
  z.strictObject({ refusal: ProviderSourceRefusalResultSchema }),
]);

interface ProviderSourceSuccess
{
  readonly provider: Provider;
}
interface ProviderSourceRejected
{
  readonly refusal: z.infer<typeof ProviderSourceRefusalResultSchema>;
}
export type ProviderSourceResult = ProviderSourceSuccess | ProviderSourceRejected;

/** What a live source needs of the canonical writer: one call for the candidates of one read. */
export interface ProviderSourceWriteOptions
{
  readonly signal?: AbortSignal;
}

export interface ProviderSourceWriter
{
  write(
    values: readonly ProviderSourceRequest[],
    options?: ProviderSourceWriteOptions,
  ): Promise<readonly ProviderSourceResult[]>;
}
