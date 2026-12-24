import { Mastra } from "@mastra/core/mastra";
import { PostgresStore } from "@mastra/pg";
import type pg from "pg";
import pino from "pino";
import { OvertureSettings } from "../../src/application/configurations/overture-configuration.ts";
import { createOvertureBatchProcessor } from "../../src/application/overture/overture-batch.ts";
import { createOvertureRegionalScanWorkflow } from "../../src/application/overture/overture-regional-scan-workflow.ts";
import type {
  IOvertureSource,
  OverturePlace,
} from "../../src/application/overture/overture-source-contract.ts";
import { ElasticsearchProviderRepository } from "../../src/infrastructure/elasticsearch/provider/elasticsearch-provider-repository.ts";
import { createProviderSourceFixture } from "./provider-source-fixture.ts";

const place: OverturePlace = {
  id: "real-first",
  position: [0.75, 0.25],
  names: ["Real fixture"],
  categoryCodes: [],
  phones: ["+12025550123"],
  emails: [],
  links: [],
  addresses: [],
  confidence: null,
  operatingStatus: null,
  contentHash: "real-source",
};

export function createOvertureRealWriterFixture(
  connectionString: string,
  node: string,
  schemaName: string,
  pool: pg.Pool,
  fetchRequest: typeof fetch,
  beforeSecond: () => Promise<void>,
  indexPrefix?: string,
)
{
  const provider = createProviderSourceFixture(pool, node, fetchRequest, indexPrefix);
  const repository = new ElasticsearchProviderRepository(node, undefined, undefined, fetch, indexPrefix);
  const cursors: number[] = [];
  const batch: IOvertureSource["batch"] = async (_assets, cursor) =>
  {
    cursors.push(cursor.row);
    if (cursor.row === 1) await beforeSecond();
    return {
      places: [cursor.row === 0 ? place : { ...place, id: "real-second", phones: ["+12025550124"] }],
      cursor: cursor.row === 0 ? { asset: 0, row: 1 } : null,
      scanned: 1,
    };
  };
  const scan = createOvertureRegionalScanWorkflow(
    createOvertureBatchProcessor(
      { batch },
      repository,
      () => Promise.resolve(new OvertureSettings(60, 1, 1, null, null)),
      (requests, signal) => provider.writer.write(requests, { signal }),
      pino({ enabled: false }),
      {
        classifyPoints: (requests) =>
          Promise.resolve(
            requests.map((request) => ({
              regionId: request.regionId,
              inside: request.points.map(() => true),
            })),
          ),
      },
    ),
    pino({ enabled: false }),
  );
  const storage = new PostgresStore({ id: schemaName, connectionString, schemaName, max: 6 });
  const mastra = new Mastra({
    storage,
    logger: false,
    workers: false,
    recovery: { workflows: "off" },
    notifications: { dispatch: { enabled: false } },
  });
  mastra.addWorkflow(scan, scan.id);
  return { ...provider, storage, mastra, scan, repository, cursors };
}
