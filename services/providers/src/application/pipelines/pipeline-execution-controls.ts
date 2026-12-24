import type { Logger } from "pino";
import type {
  IPipelineControls,
  PipelineControlKey,
  PipelineStore,
} from "../configurations/pipeline-configuration.ts";

/** What a pipeline's settings must tell the schedule. */
export interface PipelineIntervalSettings
{
  readonly intervalSeconds: number;
}

/** Common admission timing and hot controls for configured ingestion pipelines. */
export class PipelineExecutionControls<
  Parameters,
  Settings extends PipelineIntervalSettings,
>
{
  constructor(
    private readonly pipelineName: string,
    private readonly controls: IPipelineControls,
    private readonly repository: PipelineStore<Parameters, Settings>,
    private readonly logger: Logger,
  )
  {}

  async currentSettings(key: PipelineControlKey): Promise<Settings | null>
  {
    const control = await this.repository.readState(key.regionId, key.mode);
    return control === null || control.state === "DISABLED" ? null : control.settings;
  }

  async due(now: Date, signal?: AbortSignal): Promise<ReadonlyMap<string, PipelineControlKey>>
  {
    const selected = new Map<string, PipelineControlKey>();
    const keys = [...await this.controls.enabled()].sort((first, second) =>
      first.regionId.localeCompare(second.regionId)
    );
    const regions = new Map(
      (await this.controls.regions(keys.map((key) => key.regionId))).map((region) => [region.id, region]),
    );
    for (const key of keys)
    {
      signal?.throwIfAborted();
      try
      {
        const control = await this.repository.readState(key.regionId, key.mode);
        const configuration = await this.repository.readConfiguration(key.regionId);
        const region = regions.get(key.regionId);
        if (
          control?.state !== "ENABLED" || configuration === null || region?.kind !== "CITY"
        ) continue;
        const slot = Math.floor(now.getTime() / (control.settings.intervalSeconds * 1000));
        const requestId = `${key.regionId}:${key.mode}:${String(slot)}`;
        selected.set(requestId, key);
      }
      catch (error)
      {
        this.logger.error({
          event: "pipeline_schedule_configuration_invalid",
          pipelineName: this.pipelineName,
          regionId: key.regionId,
          mode: key.mode,
          err: error,
        });
      }
    }
    return selected;
  }
}
