import { type Kysely, type RawBuilder, type Selectable, sql } from "kysely";
import {
  PipelineConfiguration,
  type PipelineMode,
  PipelineModeSchema,
  PipelineState,
  type PipelineStore,
  type PipelineValueParser,
} from "../../application/configurations/pipeline-configuration.ts";
import { PipelineCompletion } from "../../application/pipelines/pipeline-completion-contract.ts";
import type { DB, IngestionPipelineCompletion, Json } from "./generated/database.ts";

function jsonb(value: unknown): RawBuilder<Json>
{
  const serialized = JSON.stringify(value);
  return sql<Json>`${serialized}::jsonb`;
}

function completionFromRow(row: Selectable<IngestionPipelineCompletion>): PipelineCompletion
{
  return PipelineCompletion.parse({
    regionId: row.regionId,
    pipelineName: row.pipelineName,
    inputFingerprint: row.inputFingerprint,
    producerVersion: row.producerVersion,
    completedAt: row.completedAt.toISOString(),
    ...(row.recordCount === null ? {} : { recordCount: row.recordCount }),
    ...(row.resultDigest === null ? {} : { resultDigest: row.resultDigest }),
    sourceRefusals: row.sourceRefusals,
    ...(row.overtureSummary === null ? {} : { overtureSummary: row.overtureSummary }),
  });
}

/** Bound to an explicit pipeline and its named concrete class parsers; no dynamic contract lookup. */
export class PostgreSqlPipelineStore<Parameters, Settings> implements PipelineStore<Parameters, Settings>
{
  readonly pipelineName: string;

  constructor(
    private readonly database: Kysely<DB>,
    pipelineName: string,
    private readonly parseParameters: PipelineValueParser<Parameters>,
    private readonly parseSettings: PipelineValueParser<Settings>,
  )
  {
    this.pipelineName = PipelineConfiguration.schema.shape.pipelineName.parse(pipelineName);
  }

  private regionId(value: string): string
  {
    return PipelineConfiguration.schema.shape.regionId.parse(value);
  }

  private requirePipeline(pipelineName: string): void
  {
    if (pipelineName !== this.pipelineName)
    {
      throw new Error("Pipeline storage contract does not match the requested pipeline");
    }
  }

  private configurationFromValue(value: unknown): PipelineConfiguration<Parameters>
  {
    const configuration = PipelineConfiguration.schema.parse(value);
    this.requirePipeline(configuration.pipelineName);
    return new PipelineConfiguration({
      regionId: configuration.regionId,
      pipelineName: configuration.pipelineName,
      parameters: this.parseParameters(configuration.parameters),
    });
  }

  private stateFromValue(value: unknown): PipelineState<Settings>
  {
    const control = PipelineState.schema.parse(value);
    this.requirePipeline(control.pipelineName);
    return new PipelineState({
      regionId: control.regionId,
      pipelineName: control.pipelineName,
      mode: control.mode,
      state: control.state,
      settings: this.parseSettings(control.settings),
    });
  }

  async readConfiguration(regionId: string): Promise<PipelineConfiguration<Parameters> | null>
  {
    const row = await this.database.selectFrom("ingestion.pipelineConfiguration").selectAll()
      .where("regionId", "=", this.regionId(regionId))
      .where("pipelineName", "=", this.pipelineName).executeTakeFirst();
    return row === undefined ? null : this.configurationFromValue(row);
  }

  async readConfigurations(): Promise<readonly PipelineConfiguration<Parameters>[]>
  {
    const rows = await this.database.selectFrom("ingestion.pipelineConfiguration").selectAll()
      .where("pipelineName", "=", this.pipelineName).execute();
    return rows.map((row) => this.configurationFromValue(row));
  }

  async writeConfiguration(
    configuration: PipelineConfiguration<Parameters>,
  ): Promise<PipelineConfiguration<Parameters>>
  {
    const validated = this.configurationFromValue(configuration);
    const parameters = jsonb(validated.parameters);
    const row = await this.database.insertInto("ingestion.pipelineConfiguration").values({
      regionId: validated.regionId,
      pipelineName: validated.pipelineName,
      parameters,
    }).onConflict((conflict) => conflict.columns(["regionId", "pipelineName"]).doUpdateSet({ parameters }))
      .returningAll().executeTakeFirstOrThrow();
    return this.configurationFromValue(row);
  }

  async readState(regionId: string, mode: PipelineMode): Promise<PipelineState<Settings> | null>
  {
    const row = await this.database.selectFrom("ingestion.pipelineState").selectAll()
      .where("regionId", "=", this.regionId(regionId))
      .where("pipelineName", "=", this.pipelineName)
      .where("mode", "=", PipelineModeSchema.parse(mode)).executeTakeFirst();
    return row === undefined ? null : this.stateFromValue(row);
  }

  async readStates(mode: PipelineMode): Promise<readonly PipelineState<Settings>[]>
  {
    const rows = await this.database.selectFrom("ingestion.pipelineState").selectAll()
      .where("pipelineName", "=", this.pipelineName)
      .where("mode", "=", PipelineModeSchema.parse(mode)).execute();
    return rows.map((row) => this.stateFromValue(row));
  }

  async writeState(state: PipelineState<Settings>): Promise<PipelineState<Settings>>
  {
    const validated = this.stateFromValue(state);
    const settings = jsonb(validated.settings);
    const row = await this.database.insertInto("ingestion.pipelineState").values({
      regionId: validated.regionId,
      pipelineName: validated.pipelineName,
      mode: validated.mode,
      state: validated.state,
      settings,
    }).onConflict((conflict) =>
      conflict.columns(["regionId", "pipelineName", "mode"]).doUpdateSet({
        state: validated.state,
        settings,
      })
    ).returningAll().executeTakeFirstOrThrow();
    return this.stateFromValue(row);
  }

  async readCompletion(
    regionId: string,
    inputFingerprint: string,
    producerVersion: number,
  ): Promise<PipelineCompletion | null>
  {
    const fingerprint = PipelineCompletion.schema.shape.inputFingerprint.parse(inputFingerprint);
    const version = PipelineCompletion.schema.shape.producerVersion.parse(producerVersion);
    const row = await this.database.selectFrom("ingestion.pipelineCompletion").selectAll()
      .where("regionId", "=", this.regionId(regionId))
      .where("pipelineName", "=", this.pipelineName)
      .where("inputFingerprint", "=", fingerprint)
      .where("producerVersion", "=", version).executeTakeFirst();
    return row === undefined ? null : completionFromRow(row);
  }

  async recordCompletion(completion: PipelineCompletion): Promise<PipelineCompletion>
  {
    const validated = new PipelineCompletion(PipelineCompletion.schema.parse(completion));
    this.requirePipeline(validated.pipelineName);
    const row = await this.database.insertInto("ingestion.pipelineCompletion").values({
      regionId: validated.regionId,
      pipelineName: validated.pipelineName,
      inputFingerprint: validated.inputFingerprint,
      producerVersion: validated.producerVersion,
      completedAt: validated.completedAt,
      recordCount: validated.recordCount ?? null,
      resultDigest: validated.resultDigest ?? null,
      sourceRefusals: jsonb(validated.sourceRefusals),
      overtureSummary: validated.overtureSummary === undefined ? null : jsonb(validated.overtureSummary),
    }).onConflict((conflict) =>
      conflict.columns(["regionId", "pipelineName", "inputFingerprint", "producerVersion"]).doNothing()
    ).returningAll().executeTakeFirst();
    if (row !== undefined) return completionFromRow(row);
    const existing = await this.readCompletion(
      validated.regionId,
      validated.inputFingerprint,
      validated.producerVersion,
    );
    if (existing === null) throw new Error("Conflicting pipeline completion is no longer available");
    if (
      existing.recordCount !== validated.recordCount || existing.resultDigest !== validated.resultDigest
      || JSON.stringify(existing.sourceRefusals) !== JSON.stringify(validated.sourceRefusals)
      || JSON.stringify(provenSummary(existing)) !== JSON.stringify(provenSummary(validated))
    )
    {
      throw new Error("Pipeline completion proof differs for the same input and producer version");
    }
    return existing;
  }
}

/** The release and refusals a retried completion must repeat; its timing differs on every attempt. */
function provenSummary(completion: PipelineCompletion): object | undefined
{
  const summary = completion.overtureSummary;
  return summary === undefined
    ? undefined
    : { release: summary.release, refusalCounts: summary.refusalCounts };
}
