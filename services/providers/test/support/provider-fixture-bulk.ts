import type { Provider } from "../../src/domain/entities/provider/provider.ts";
import { providerDocument } from "../../src/infrastructure/elasticsearch/provider/provider-document.ts";
import { providerIndex } from "../../src/infrastructure/elasticsearch/provider/provider-index.ts";

export function providerFixtureBulk(providers: readonly Provider[], indexPrefix: string): string
{
  const { alias } = providerIndex(indexPrefix);
  return providers.flatMap((provider) => [
    JSON.stringify({ index: { _index: alias, _id: provider.providerId } }),
    JSON.stringify(providerDocument(provider)),
  ]).join("\n") + "\n";
}
