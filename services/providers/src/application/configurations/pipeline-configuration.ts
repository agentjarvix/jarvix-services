import { z } from "zod";
import type { PipelineCompletion } from "../pipelines/pipeline-completion-contract.ts";

export const PipelineModeSchema = z.enum(["LIVE"]);

export type PipelineMode = z.infer<typeof PipelineModeSchema>;

export const PipelineControlStateSchema = z.enum(["ENABLED", "DRAINING", "DISABLED"]);

export type PipelineControlState = z.infer<typeof PipelineControlStateSchema>;

export const PipelineNameSchema = z.string().regex(/\S/u);

// The concrete pipeline's owning schema validates and reconstructs this object at the boundary.
const PipelineParametersContainerSchema = z.unknown().refine(
  (value) => value !== null && typeof value === "object" && !Array.isArray(value),
  { error: "Pipeline parameters and settings require a concrete object contract." },
);

export const PipelineConfigurationSchema = z.strictObject({
  regionId: z.uuidv7(),
  pipelineName: PipelineNameSchema,
  parameters: PipelineParametersContainerSchema,
});

export interface PipelineConfigurationValues<Parameters>
{
  readonly regionId: string;
  readonly pipelineName: string;
  readonly parameters: Parameters;
}

/** Common identity with the validated, concrete pipeline parameter class retained. */
export class PipelineConfiguration<Parameters>
{
  static readonly schema = PipelineConfigurationSchema;
  readonly regionId: string;
  readonly pipelineName: string;
  readonly parameters: Parameters;

  constructor(values: PipelineConfigurationValues<Parameters>)
  {
    const configuration = PipelineConfiguration.schema.parse(values);
    this.regionId = configuration.regionId;
    this.pipelineName = configuration.pipelineName;
    this.parameters = values.parameters;
  }
}

export const PipelineStateSchema = z.strictObject({
  regionId: z.uuidv7(),
  pipelineName: PipelineNameSchema,
  mode: PipelineModeSchema,
  state: PipelineControlStateSchema,
  settings: PipelineParametersContainerSchema,
});

export interface PipelineStateValues<Settings>
{
  readonly regionId: string;
  readonly pipelineName: string;
  readonly mode: PipelineMode;
  readonly state: PipelineControlState;
  readonly settings: Settings;
}

export class PipelineState<Settings>
{
  static readonly schema = PipelineStateSchema;
  readonly regionId: string;
  readonly pipelineName: string;
  readonly mode: PipelineMode;
  readonly state: PipelineControlState;
  readonly settings: Settings;

  constructor(values: PipelineStateValues<Settings>)
  {
    const control = PipelineState.schema.parse(values);
    this.regionId = control.regionId;
    this.pipelineName = control.pipelineName;
    this.mode = control.mode;
    this.state = control.state;
    this.settings = values.settings;
  }
}
export interface PipelineRegion
{
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly municipalityCode: string | null;
}
export type PipelineValueParser<Value> = (value: unknown) => Value;

export interface PipelineControlKey
{
  readonly regionId: string;
  readonly mode: PipelineMode;
}

export interface ScheduledPipelineKey extends PipelineControlKey
{
  readonly inputData?: unknown;
}

export interface IPipelineControls
{
  enabled(): Promise<readonly PipelineControlKey[]>;
  /** Many regions in one call; an unknown id is absent. */
  regions(regionIds: readonly string[]): Promise<readonly PipelineRegion[]>;
}

export interface PipelineStore<Parameters, Settings>
{
  readConfiguration(regionId: string): Promise<PipelineConfiguration<Parameters> | null>;
  /** Every configuration of the pipeline in one read, for a selection that spans all cities. */
  readConfigurations(): Promise<readonly PipelineConfiguration<Parameters>[]>;
  writeConfiguration(
    configuration: PipelineConfiguration<Parameters>,
  ): Promise<PipelineConfiguration<Parameters>>;
  readState(regionId: string, mode: PipelineState<Settings>["mode"]): Promise<PipelineState<Settings> | null>;
  /** Every state of the pipeline in one mode, in one read. */
  readStates(mode: PipelineState<Settings>["mode"]): Promise<readonly PipelineState<Settings>[]>;
  writeState(state: PipelineState<Settings>): Promise<PipelineState<Settings>>;
  readCompletion(
    regionId: string,
    inputFingerprint: string,
    producerVersion: number,
  ): Promise<PipelineCompletion | null>;
  recordCompletion(completion: PipelineCompletion): Promise<PipelineCompletion>;
}
