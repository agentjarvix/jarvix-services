import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type DatabaseEnvironment,
  startDatabaseEnvironment,
} from "../persistence/postgresql/support/database-environment.ts";
import { PostgreSqlCityLoadRequests } from "../src/infrastructure/postgresql/postgresql-city-load-requests.ts";

interface LoadRow
{
  readonly pipelineName: string;
  readonly mode: string;
  readonly state: string;
}

interface RowCount
{
  readonly rows: number;
}

const city = "0199d000-0000-7000-8000-000000000011";
const otherCity = "0199d000-0000-7000-8000-000000000012";

let database: DatabaseEnvironment;
let runtime: pg.Pool;
let owner: pg.Pool;

beforeAll(async () =>
{
  database = await startDatabaseEnvironment();
  runtime = new pg.Pool({ connectionString: database.connectionUrl("providers"), max: 2 });
  owner = new pg.Pool({ connectionString: database.connectionUrl("providers_loader_login"), max: 2 });
}, 300000);

afterAll(async () =>
{
  await Promise.all([runtime.end(), owner.end()]);
  await database.stop();
}, 300000);

describe("The load a search asks for", () =>
{
  it("enables the Overture load of the city once, as an administrator would, and leaves it alone on a second ask", async () =>
  {
    const requests = new PostgreSqlCityLoadRequests(runtime);
    await requests.request(city);
    const rows = async () =>
      (await owner.query<LoadRow>(
        `SELECT configuration.pipeline_name AS "pipelineName", state.mode, state.state
         FROM ingestion.pipeline_configuration AS configuration
         JOIN ingestion.pipeline_state AS state USING (region_id, pipeline_name)
         WHERE configuration.region_id = $1`,
        [city],
      )).rows;
    expect(await rows()).toEqual([{ pipelineName: "overture-import", mode: "LIVE", state: "ENABLED" }]);
    // An administrator's choice after the first ask stands: a paused city is not enabled again.
    await owner.query("UPDATE ingestion.pipeline_state SET state = 'DISABLED' WHERE region_id = $1", [city]);
    await requests.request(city);
    expect(await rows()).toEqual([{ pipelineName: "overture-import", mode: "LIVE", state: "DISABLED" }]);
    const count = await owner.query<RowCount>(
      "SELECT count(*)::int AS rows FROM ingestion.pipeline_configuration WHERE region_id = $1",
      [city],
    );
    expect(count.rows).toEqual([{ rows: 1 }]);
  });

  it("is the only thing the answering login can do to the pipeline: it cannot read or write the tables", async () =>
  {
    const refused: readonly string[] = [
      "SELECT * FROM ingestion.pipeline_configuration",
      "SELECT * FROM ingestion.pipeline_state",
      `INSERT INTO ingestion.pipeline_configuration (region_id, pipeline_name, parameters)
       VALUES ('${otherCity}', 'overture-import', '{}')`,
      `INSERT INTO ingestion.pipeline_state (region_id, pipeline_name, mode, state, settings)
       VALUES ('${otherCity}', 'overture-import', 'LIVE', 'ENABLED', '{}')`,
      "UPDATE ingestion.pipeline_state SET state = 'ENABLED'",
      "UPDATE ingestion.pipeline_configuration SET parameters = '{}'",
      "DELETE FROM ingestion.pipeline_configuration",
    ];
    for (const statement of refused)
    {
      const error = await runtime.query(statement).then(() => null, (failure: unknown) => failure);
      // 42501 is "permission denied": refused for want of a grant, not for a name that is wrong.
      expect(error instanceof pg.DatabaseError ? error.code : error, statement).toBe("42501");
    }
    const none = await owner.query("SELECT 1 FROM ingestion.pipeline_configuration WHERE region_id = $1", [
      otherCity,
    ]);
    expect(none.rows).toEqual([]);
  });

  it("takes no pipeline argument and a login other than the runtime one cannot call it", async () =>
  {
    const error = await runtime.query("SELECT ingestion.request_city_load($1::uuid, 'cnpj-import')", [
      otherCity,
    ])
      .then(() => null, (failure: unknown) => failure);
    expect(error instanceof pg.DatabaseError ? error.code : error).toBe("42883");
    const writer = new pg.Pool({
      connectionString: database.connectionUrl("providers_catalog_writer_login"),
      max: 1,
    });
    try
    {
      const refused = await writer.query("SELECT ingestion.request_city_load($1::uuid)", [otherCity])
        .then(() => null, (failure: unknown) => failure);
      expect(refused instanceof pg.DatabaseError ? refused.code : refused).toBe("42501");
    }
    finally
    {
      await writer.end();
    }
  });
});
