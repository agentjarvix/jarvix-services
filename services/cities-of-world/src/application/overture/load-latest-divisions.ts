import { compareOvertureReleases } from "@agentjarvix/sdk/overture";
import type {
  OvertureDivisionsOperations,
  OverturePublicationResult,
} from "./overture-divisions-contract.ts";

/** What the load needs to know of the world: which release is the latest, and which one the catalog holds. */
export interface LatestDivisionsDependencies extends OvertureDivisionsOperations
{
  /** The releases Overture has published, oldest first. */
  releases(signal: AbortSignal): Promise<readonly string[]>;
  /** The release the catalog holds, or null when it holds none. */
  publishedRelease(): Promise<string | null>;
}

/** What one load did: nothing, because the catalog already holds the latest release, or a release it published. */
export interface CurrentDivisions
{
  readonly status: "CURRENT";
  readonly release: string;
}
export interface LoadedDivisions
{
  readonly status: "LOADED";
  readonly release: string;
  readonly result: OverturePublicationResult;
}
export type LatestDivisionsOutcome = CurrentDivisions | LoadedDivisions;

/**
 * One load: when Overture has a release newer than the one the catalog holds, captures the municipality bridge and
 * publishes that release. It does the work once and returns; a failure throws, and the next day's load starts again
 * from the latest release, as nothing of a half-done one is kept: the publication is a single transaction.
 */
export async function loadLatestDivisions(
  dependencies: LatestDivisionsDependencies,
  signal: AbortSignal,
): Promise<LatestDivisionsOutcome>
{
  const latest = (await dependencies.releases(signal)).at(-1);
  if (latest === undefined) throw new Error("Overture catalog has no releases");
  const published = await dependencies.publishedRelease();
  if (published !== null && compareOvertureReleases(latest, published) <= 0)
  {
    return { status: "CURRENT", release: latest };
  }
  signal.throwIfAborted();
  const bridge = await dependencies.captureBridge(signal);
  const result = await dependencies.publish({ release: latest, bridge }, signal);
  return { status: "LOADED", release: latest, result };
}
