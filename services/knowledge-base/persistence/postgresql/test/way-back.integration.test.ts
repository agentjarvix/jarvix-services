import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type DatabaseEnvironment, startDatabaseEnvironment } from "../support/database-environment.ts";

/** The scripts that go back from V9, on a database that has it. */
const folder = fileURLToPath(new URL("../way-back/V9", import.meta.url));
const look = readFileSync(`${folder}/0-look.sql`, "utf8");
const back = readFileSync(`${folder}/1-columns.sql`, "utf8");

interface IdRow
{
  readonly id: string;
}

let environment: DatabaseEnvironment;
let owner: pg.Client;

beforeAll(async () =>
{
  environment = await startDatabaseEnvironment();
  owner = new pg.Client({ connectionString: environment.connectionUrl("knowledge_owner") });
  await owner.connect();
}, 300000);

afterAll(async () =>
{
  await owner.end();
  await environment.stop();
}, 300000);

it("goes back from V9 only with the service stopped, keeps the notes, and changes nothing the second time", async () =>
{
  const { rows: [note] } = await owner.query<IdRow>(
    `INSERT INTO source (application_id, tenant_id, kind, address, language, replaces_key, replaces_version)
     VALUES ('app', 'one', 'NOTE', 'note:one', 'portuguese', 'd_x/p-1', 1) RETURNING id`,
  );
  expect((await owner.query(look)).rows).toMatchObject([{
    notes_that_replace_a_passage: "1",
    columns_to_drop: "3",
    migrations_to_forget: "1",
  }]);

  const service = new pg.Client({ connectionString: environment.connectionUrl("knowledge") });
  await service.connect();
  await expect(owner.query(back)).rejects.toThrow("The Knowledge Base is still connected");
  await owner.query("ROLLBACK");
  await service.end();

  // The server takes a moment to end the session of a client that left.
  await expect.poll(async () =>
  {
    try
    {
      await owner.query(back);
      return "done";
    }
    catch (error)
    {
      await owner.query("ROLLBACK");
      return String(error);
    }
  }, { timeout: 10_000 }).toBe("done");
  const nothing = [{
    notes_that_replace_a_passage: "0",
    passages_with_a_page: "0",
    columns_to_drop: "0",
    migrations_to_forget: "0",
  }];
  expect((await owner.query(look)).rows).toEqual(nothing);
  expect((await owner.query<IdRow>("SELECT id FROM source WHERE address = 'note:one'")).rows).toEqual([note]);

  await owner.query(back);
  expect((await owner.query(look)).rows).toEqual(nothing);
});
