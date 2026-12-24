import { vi } from "vitest";
import type { ProviderIdentifier } from "../../src/domain/entities/provider/provider-facts.ts";
import type { Provider } from "../../src/domain/entities/provider/provider.ts";
import type { IProviderRepository } from "../../src/domain/repositories/provider/i-provider-repository.ts";

/** The batch lookup of a test Provider repository: each identifier names the Provider the callback returns for it. */
export function providerLookup(retained: (identifier: ProviderIdentifier) => Provider | null)
{
  return {
    findByIdentifiers: vi.fn<IProviderRepository["findByIdentifiers"]>((identifiers) =>
      Promise.resolve(identifiers.map((identifier) => retained(identifier)))
    ),
  };
}
