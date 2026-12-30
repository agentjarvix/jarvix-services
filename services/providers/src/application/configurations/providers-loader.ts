import { OvertureImportError } from "@agentjarvix/sdk/overture";
import { CamelCasePlugin, Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import type { Logger } from "pino";
import { z } from "zod";
import type { ICities } from "../../domain/repositories/cities/i-cities.ts";
import { ElasticsearchProviderRepository } from "../../infrastructure/elasticsearch/provider/elasticsearch-provider-repository.ts";
import { OvertureSource } from "../../infrastructure/overture/overture-source.ts";
import type { DB } from "../../infrastructure/postgresql/generated/database.ts";
import { PostgreSqlOvertureScanProgress } from "../../infrastructure/postgresql/overture-scan-progress.ts";
import { PostgreSqlPipelineControls } from "../../infrastructure/postgresql/pipeline-controls.ts";
import { withPipelineOwnership } from "../../infrastructure/postgresql/pipeline-ownership.ts";
import { PostgreSqlPipelineStore } from "../../infrastructure/postgresql/pipeline-store.ts";
import { readOvertureLoadProfile } from "../../infrastructure/postgresql/read-overture-load-profile.ts";
import { ProviderWriter } from "../../infrastructure/provider-write/provider-writer.ts";
import { createOvertureBatchProcessor } from "../overture/overture-batch.ts";
import { maximumParallelScans, OvertureLoadLoop } from "../overture/overture-load-loop.ts";
import { createOverturePublicationReader } from "../overture/overture-publication-reader.ts";
import { scanOvertureRegion } from "../overture/overture-region-scan.ts";
import { selectOvertureRegionalWork } from "../overture/overture-regional-selection.ts";
import type { IOvertureSource } from "../overture/overture-source-contract.ts";
import type { ProviderSourceRequest, ProviderSourceResult } from "../providers/provider-write-contract.ts";
import { overturePipelineName, OvertureSettings } from "./overture-configuration.ts";

export interface ProvidersLoaderConfiguration
{
  /** The loader's login: it writes the catalog and the pipeline tables. */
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
  /** How long the load waits between rounds; a minute when absent. */
  readonly roundMilliseconds?: number;
}

const OvertureControlMetadataSchema = z.record(z.string(), z.unknown());

/**
 * The process that loads the provider catalog from Overture, apart from the one that answers requests: real
 * repositories and the loop that scans each city that has no receipt for its present input, under that city's lock.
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
  // Holds one connection per running scan, each for the hours its city's lock is held. A half-open connection (a node
  // that lost the network) must be noticed in about a minute, not after the server's default of two hours, or the server
  // would drop the backend and release the lock while this process still scans. The values are the Runtime's JobLocks.
  const regionalPool = new pg.Pool({
    connectionString: configuration.databaseUrl,
    max: maximumParallelScans,
    keepAlive: true,
  });
  regionalPool.on("connect", (client) =>
  {
    client.query(
      "SET tcp_keepalives_idle = 30; SET tcp_keepalives_interval = 10; SET tcp_keepalives_count = 3",
    )
      .catch((error: unknown) =>
        configuration.logger.error({ event: "providers_loader_keepalive_failed", err: error })
      );
  });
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
  const readPublication = createOverturePublicationReader(source);
  const progress = new PostgreSqlOvertureScanProgress(database);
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
  // Aborted first when the loader drains: no round or scan outlives the shutdown holding a pool client.
  const shutdown = new AbortController();
  let closing: Promise<void> | undefined;
  const loop = new OvertureLoadLoop({
    due: async (now, stepSignal) =>
    {
      const signal = AbortSignal.any([stepSignal, shutdown.signal]);
      signal.throwIfAborted();
      const profile = await readOvertureLoadProfile(queryPool);
      const publication = await readPublication(profile.catalogUrl, profile.intervalSeconds, now, signal);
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
    withRegionLock: (regionId, operation) =>
      withPipelineOwnership(regionalPool, regionId, overturePipelineName, operation),
    scan: (admission, signal) =>
      scanOvertureRegion(
        { progress, processBatch: batch, repository, logger: configuration.logger, now: Date.now },
        admission,
        signal,
      ),
    logger: configuration.logger,
    now: Date.now,
    maxParallelScans: maximumParallelScans,
    intervalMilliseconds: configuration.roundMilliseconds ?? 60_000,
  });
  const close = (): Promise<void> =>
  {
    closing ??= (async () =>
    {
      const failures: unknown[] = [];
      shutdown.abort(new Error("Providers loader is shutting down"));
      try
      {
        await loop.idle();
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
    return { providers, writer, loop, shutdown: shutdown.signal, close };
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
