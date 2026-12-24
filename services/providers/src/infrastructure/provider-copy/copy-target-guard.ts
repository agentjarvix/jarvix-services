import { providerIndex } from "../elasticsearch/provider/provider-index.ts";

/** Where one side of a copy lives: the cluster and the optional prefix that names its index. */
export interface ProviderCopyEndpoint
{
  readonly url: string;
  readonly indexPrefix?: string;
}

function location(endpoint: ProviderCopyEndpoint): string
{
  const url = new URL(endpoint.url);
  return `${url.origin}${url.pathname.replace(/\/+$/u, "")}`;
}

/**
 * Refuses a copy whose source and target are the same index: the same cluster address and the same alias. Copying
 * there would rewrite the live catalog of the Jarvix it reads from, and strip from its documents the fields only that
 * Jarvix reads. It runs before any document is read or written.
 */
export function assertCopyTargetDiffersFromSource(
  source: ProviderCopyEndpoint,
  target: ProviderCopyEndpoint,
): void
{
  if (
    location(source) === location(target)
    && providerIndex(source.indexPrefix).alias === providerIndex(target.indexPrefix).alias
  )
  {
    throw new Error(
      `The copy source and target are the same index (${providerIndex(target.indexPrefix).alias} at ${
        location(target)
      }); give the target another cluster or another index prefix.`,
    );
  }
}
