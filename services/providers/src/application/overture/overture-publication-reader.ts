import { compareOvertureReleases } from "@agentjarvix/sdk/overture";
import type { IOvertureSource } from "./overture-source-contract.ts";

type Publication = Awaited<ReturnType<IOvertureSource["publication"]>>;

/**
 * The latest Places publication, read once per interval and kept for the rounds of that interval, so that the cities of
 * a round pin the same publication and the catalog is not asked once per city or once per round.
 */
interface KeptPublication
{
  readonly slot: number;
  readonly catalogUrl: string;
  readonly publication: Publication;
}

export function createOverturePublicationReader(source: Pick<IOvertureSource, "releases" | "publication">)
{
  let kept: KeptPublication | undefined;
  return async (
    catalogUrl: string,
    intervalSeconds: number,
    now: Date,
    signal: AbortSignal,
  ): Promise<Publication> =>
  {
    const slot = Math.floor(now.getTime() / (intervalSeconds * 1000));
    if (kept?.slot === slot && kept.catalogUrl === catalogUrl) return kept.publication;
    const release = [...await source.releases(catalogUrl, signal)].sort(compareOvertureReleases).at(-1);
    if (release === undefined) throw new Error("Overture catalog has no release");
    const publication = await source.publication(catalogUrl, release, signal);
    if (publication.release !== release) throw new Error("Overture publication identity changed");
    kept = { slot, catalogUrl, publication };
    return publication;
  };
}
