import { OvertureImportError } from "@agentjarvix/sdk/overture";
import type { ICities } from "../../domain/repositories/cities/i-cities.ts";
import type { OvertureLoadProfile } from "../../domain/repositories/provider/overture-load-profile.ts";
import { overtureProducerVersion } from "../configurations/overture-configuration.ts";
import type {
  IPipelineControls,
  PipelineStore,
  ScheduledPipelineKey,
} from "../configurations/pipeline-configuration.ts";
import { captureOvertureRegionalAdmission } from "./overture-regional-admission-workflow.ts";
import { type IOvertureSource } from "./overture-source-contract.ts";

/** Select enabled cities by the receipt for their captured input. */
export async function selectOvertureRegionalWork(
  now: Date,
  controls: IPipelineControls,
  repository: Pick<PipelineStore<unknown, unknown>, "readState" | "readConfiguration" | "readCompletion">,
  cities: Pick<ICities, "readRegions" | "readBoundaries">,
  source: Pick<IOvertureSource, "releases" | "publication">,
  readProfile: () => Promise<OvertureLoadProfile>,
  signal: AbortSignal,
  publication?: Awaited<ReturnType<IOvertureSource["publication"]>>,
): Promise<ReadonlyMap<string, ScheduledPipelineKey>>
{
  const due = new Map<string, ScheduledPipelineKey>();
  for (const key of await controls.enabled())
  {
    signal.throwIfAborted();
    let pinned: Awaited<ReturnType<typeof captureOvertureRegionalAdmission>>;
    try
    {
      pinned = await captureOvertureRegionalAdmission(
        repository,
        cities,
        source,
        readProfile,
        [
          key.regionId,
          key.mode,
        ],
        signal,
        publication,
      );
    }
    catch (error)
    {
      if (
        error instanceof OvertureImportError
        && (error.code === "OVERTURE_CONTROL_PAUSED" || error.code === "OVERTURE_BOUNDARY_UNAVAILABLE")
      ) continue;
      throw error;
    }
    const receipt = await repository.readCompletion(
      pinned.regionId,
      pinned.fingerprint,
      overtureProducerVersion,
    );
    signal.throwIfAborted();
    if (receipt !== null) continue;
    if (pinned.loadProfile === undefined) throw new Error("Overture profile required for regional selection");
    due.set(`${pinned.regionId}:${pinned.mode}:${pinned.fingerprint}:${String(now.getTime())}`, {
      regionId: pinned.regionId,
      mode: pinned.mode,
      inputData: pinned,
    });
  }
  return due;
}
