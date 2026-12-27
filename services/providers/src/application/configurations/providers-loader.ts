import { OvertureImportError } from "@agentjarvix/sdk/overture";
import { Mastra } from "@mastra/core/mastra";
import { PostgresStoreVNext } from "@mastra/pg";
import { CamelCasePlugin, Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import type { Logger } from "pino";
import { z } from "zod";
import type { ICities } from "../../domain/repositories/cities/i-cities.ts";
import { ElasticsearchProviderRepository } from "../../infrastructure/elasticsearch/provider/elasticsearch-provider-repository.ts";
import {
  createOverturePublicationCheck,
  readScheduledOverturePublication,
} from "../../infrastructure/mastra/overture-publication-check.ts";
import { OvertureRegionalController } from "../../infrastructure/mastra/overture-regional-controller.ts";
import {
  createPipelineScheduleWorkflow,
  type PipelineScheduleBinding,
} from "../../infrastructure/mastra/pipeline-schedule-workflow.ts";
import { OvertureSource } from "../../infrastructure/overture/overture-source.ts";
import { PinoMastraLogger } from "../../infrastructure/pino/pino-mastra-logger.ts";
import type { DB } from "../../infrastructure/postgresql/generated/database.ts";
import { PostgreSqlPipelineControls } from "../../infrastructure/postgresql/pipeline-controls.ts";
import { PostgreSqlPipelineStore } from "../../infrastructure/postgresql/pipeline-store.ts";
import { readOvertureLoadProfile } from "../../infrastructure/postgresql/read-overture-load-profile.ts";
import { ProviderWriter } from "../../infrastructure/provider-write/provider-writer.ts";
import { createOvertureBatchProcessor } from "../overture/overture-batch.ts";
import { createOvertureRegionalAdmissionWorkflow } from "../overture/overture-regional-admission-workflow.ts";
import { createOvertureRegionalScanWorkflow } from "../overture/overture-regional-scan-workflow.ts";
import { selectOvertureRegionalWork } from "../overture/overture-regional-selection.ts";
import { createOvertureRegionalWorkflow } from "../overture/overture-regional-workflow.ts";
import type { IOvertureSource } from "../overture/overture-source-contract.ts";
import { causeChain } from "../pipelines/failure-causes.ts";
import type { ProviderSourceRequest, ProviderSourceResult } from "../providers/provider-write-contract.ts";
import {
  overturePipelineName,
  overtureProducerVersion,
  OvertureRegionalAdmissionSchema,
  OvertureSettings,
} from "./overture-configuration.ts";

interface SchemaRow
{
  readonly schema: string | null;
}

export interface ProvidersLoaderConfiguration
{
  /** The loader's login: it writes the catalog, the pipeline tables and Mastra's runs. */
  readonly databaseUrl: string;
  readonly elasticsearchUrl: string;
  /** Names every index of this deployment; a test run keeps its own. */
  readonly elasticsearchIndexPrefix?: string;
  readonly elasticsearchUsername?: string;
  readonly elasticsearchPassword?: string;
  readonly logger: Logger;
  /** The one way the loader asks cities-of-world, over the network. */
  readonly cities: ICities;
  /** Where the Overture pipeline reads from; the public Overture catalog when absent. */
  readonly overtureSource?: IOvertureSource;
}

const OvertureControlMetadataSchema = z.record(z.string(), z.unknown());

/**
 * The process that loads the provider catalog from Overture, apart from the one that answers requests: real
 * repositories, Mastra's own storage and the scheduler that runs one pipeline per city. Operational clients never
 * enter a workflow's durable input.
 */
export async function createProvidersLoader(configuration: ProvidersLoaderConfiguration)
{
  if (
    (configuration.elasticsearchUsername === undefined)
    !== (configuration.elasticsearchPassword === undefined)
  )
  {
    throw new Error("Elasticsearch username and password must be provided together");
  }
  const queryPool = new pg.Pool({ connectionString: configuration.databaseUrl });
  const regionalPool = new pg.Pool({ connectionString: configuration.databaseUrl });
  const writerPool = new pg.Pool({ connectionString: configuration.databaseUrl });
  for (const pool of [queryPool, regionalPool, writerPool])
  {
    pool.on(
      "error",
      (error: Error) =>
        configuration.logger.error({ event: "providers_loader_database_idle_error", err: error }),
    );
  }
  const database = new Kysely<DB>({
    dialect: new PostgresDialect({ pool: queryPool }),
    plugins: [new CamelCasePlugin({ maintainNestedObjectKeys: true })],
  });
  const providers = new ElasticsearchProviderRepository(
    configuration.elasticsearchUrl,
    configuration.elasticsearchUsername,
    configuration.elasticsearchPassword,
    undefined,
    configuration.elasticsearchIndexPrefix,
  );
  // A Provider write holds its keys' rows while its documents are written: writerPool serves only these writes.
  const writer = new ProviderWriter(writerPool, providers);
  const cities = configuration.cities;
  const source = configuration.overtureSource ?? new OvertureSource();
  const publicationCheck = createOverturePublicationCheck(source);
  const repository = new PostgreSqlPipelineStore(
    database,
    overturePipelineName,
    (value) => OvertureControlMetadataSchema.parse(value),
    (value) => OvertureControlMetadataSchema.parse(value),
  );
  const controls = new PostgreSqlPipelineControls(database, overturePipelineName, cities);
  const publishSources = async (
    requests: readonly ProviderSourceRequest[],
    signal: AbortSignal,
    regionId?: string,
  ): Promise<readonly ProviderSourceResult[]> =>
  {
    signal.throwIfAborted();
    // Nothing reads an Overture batch back right after it is written, so it does not wait for the index refresh.
    const result = await writer.write(requests, {
      signal,
      waitForRefresh: false,
      observe: (group) => configuration.logger.info({ event: "overture_write_group", regionId, ...group }),
    });
    signal.throwIfAborted();
    return result;
  };
  const batch = createOvertureBatchProcessor(
    source,
    providers,
    async (input, signal) =>
    {
      signal.throwIfAborted();
      const control = await repository.readState(input.admission.regionId, input.admission.mode);
      signal.throwIfAborted();
      if (control === null || control.state === "DISABLED")
      {
        throw new OvertureImportError("OVERTURE_CONTROL_PAUSED", true);
      }
      const profile = input.admission.loadProfile;
      if (profile === undefined) throw new OvertureImportError("OVERTURE_LOAD_PROFILE_MISSING");
      return new OvertureSettings(
        profile.intervalSeconds,
        profile.scanBatchSize,
        profile.writeBatchSize,
        null,
        null,
      );
    },
    publishSources,
    configuration.logger,
    cities,
  );
  const regional = createOvertureRegionalWorkflow(
    createOvertureRegionalAdmissionWorkflow(
      repository,
      cities,
      source,
      configuration.logger,
      () => readOvertureLoadProfile(queryPool),
    ),
    createOvertureRegionalScanWorkflow(batch, configuration.logger),
    repository,
  );
  // The login's search_path names the service schema, and Mastra keeps its tables there beside the service's own.
  const databaseSchema = (await queryPool.query<SchemaRow>("SELECT current_schema() AS schema")).rows[0]
    ?.schema;
  if (databaseSchema === undefined || databaseSchema === null)
  {
    throw new Error("The loader login has no schema");
  }
  const storage = new PostgresStoreVNext({
    id: "providers",
    schemaName: databaseSchema,
    disableInit: true,
    connectionString: configuration.databaseUrl,
    observability: { connectionString: configuration.databaseUrl, schemaName: databaseSchema },
  });
  const mastra = new Mastra({
    storage,
    logger: new PinoMastraLogger(configuration.logger),
    workflows: { [regional.id]: regional, [publicationCheck.id]: publicationCheck },
    recovery: { workflows: "off" },
    notifications: { dispatch: { enabled: false } },
  });
  const controller = new OvertureRegionalController(regional, regionalPool);
  // Aborted first when the loader drains: no scheduled read or run outlives the shutdown holding a pool client.
  const shutdown = new AbortController();
  let closing: Promise<void> | undefined;
  const binding: PipelineScheduleBinding = {
    pipelineName: overturePipelineName,
    workflow: regional,
    due: async (now, stepSignal) =>
    {
      const signal = AbortSignal.any([stepSignal, shutdown.signal]);
      signal.throwIfAborted();
      const profile = await readOvertureLoadProfile(queryPool);
      const publication = await readScheduledOverturePublication(
        publicationCheck,
        regionalPool,
        profile.catalogUrl,
        profile.intervalSeconds,
        now,
        signal,
      );
      if (publication === null) return new Map();
      return selectOvertureRegionalWork(
        now,
        controls,
        repository,
        cities,
        source,
        () => readOvertureLoadProfile(queryPool),
        signal,
        publication,
      );
    },
    recover: (requestId, regionId) => controller.recover(requestId, regionId),
    settled: async (admission) =>
    {
      const pinned = OvertureRegionalAdmissionSchema.parse(admission);
      return await repository.readCompletion(pinned.regionId, pinned.fingerprint, overtureProducerVersion)
        !== null;
    },
  };
  const close = (): Promise<void> =>
  {
    closing ??= (async () =>
    {
      const failures: unknown[] = [];
      shutdown.abort(new Error("Providers loader is shutting down"));
      try
      {
        await mastra.scheduler?.stop();
        await mastra.shutdown();
      }
      catch (error)
      {
        failures.push(error);
      }
      const closed = await Promise.allSettled([database.destroy(), regionalPool.end(), writerPool.end()]);
      for (const result of closed)
      {
        if (result.status === "rejected") failures.push(result.reason);
      }
      if (failures.length > 0) throw new AggregateError(failures, "Providers loader could not be closed");
    })();
    return closing;
  };
  try
  {
    await providers.initialize();
    const schedule = createPipelineScheduleWorkflow(
      [binding],
      regionalPool,
      (failure) =>
        configuration.logger.error({
          event: failure.regionId === undefined
            ? "pipeline_schedule_due_failed"
            : "pipeline_schedule_region_failed",
          pipelineName: failure.pipelineName,
          regionId: failure.regionId,
          runId: failure.runId,
          causes: causeChain(failure.error),
          err: failure.error,
        }),
      () => closing === undefined,
    );
    mastra.addWorkflow(schedule, "schedule");
    return { mastra, providers, writer, close };
  }
  catch (error)
  {
    try
    {
      await close();
    }
    catch (cleanupError)
    {
      throw new AggregateError([error, cleanupError], "Providers loader initialization and cleanup failed", {
        cause: cleanupError,
      });
    }
    throw error;
  }
}
