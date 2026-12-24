import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { Provider } from "../../../domain/entities/provider/provider.ts";
import { ProviderStorageError } from "../../../domain/exceptions/provider/provider-storage-error.ts";

const ProviderDocumentSchema = Provider.schema.safeExtend({
  phoneKeys: z.array(z.string()).readonly(),
  verifiedWhatsApp: z.boolean().default(false),
});

/** Resolve the latest conclusive answer separately for each Channel and address. */
export function hasVerifiedWhatsApp(provider: Provider): boolean
{
  return (provider.contactCandidates ?? []).some((contact) =>
    contact.kind !== "EMAIL" && provider.hasVerifiedWhatsAppAddress(contact.value, contact.countryCode)
  );
}

/** The index projection is derived storage data, never part of the domain state. */
export function providerDocument(provider: Provider): z.infer<typeof ProviderDocumentSchema>
{
  return ProviderDocumentSchema.parse({
    ...provider.toJSON(),
    phoneKeys: provider.phoneKeys,
    verifiedWhatsApp: hasVerifiedWhatsApp(provider),
  });
}

export function readProviderDocument(value: unknown): Provider
{
  const { phoneKeys, verifiedWhatsApp, ...state } = ProviderDocumentSchema.parse(value);
  const provider = Provider.parse(state);
  if (!isDeepStrictEqual(phoneKeys, provider.phoneKeys))
  {
    throw new ProviderStorageError("Provider phone projection differs from its attributable contacts");
  }
  if (verifiedWhatsApp !== hasVerifiedWhatsApp(provider))
  {
    throw new ProviderStorageError(
      "Provider Channel verification projection differs from its attributable facts",
    );
  }
  return provider;
}
