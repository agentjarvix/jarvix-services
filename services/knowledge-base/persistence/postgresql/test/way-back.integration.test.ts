import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type DatabaseEnvironment, startDatabaseEnvironment } from "../support/database-environment.ts";

/** The scripts that go back from a version, on a database that stops at it. */
interface SiteIdRow
{
  readonly id: string;
}

function scriptOf(version: string, name: string): string
{
  return readFileSync(fileURLToPath(new URL(`../way-back/${version}/${name}`, import.meta.url)), "utf8");
}
const look = scriptOf("V9", "0-look.sql");
const back = scriptOf("V9", "1-columns.sql");

interface IdRow
{
  readonly id: string;
}

let environment: DatabaseEnvironment;
let owner: pg.Client;

beforeAll(async () =>
{
  // The way back from V9 is used before the ones after it, so it runs on a database that stops at V9.
  environment = await startDatabaseEnvironment("9");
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

it(
  "goes back from V12: what answers stays, what waited goes, and the second time changes nothing",
  async () =>
  {
    const lookAt12 = scriptOf("V12", "0-look.sql");
    const backFrom12 = scriptOf("V12", "1-columns.sql");
    const environment12 = await startDatabaseEnvironment("12");
    const owner12 = new pg.Client({ connectionString: environment12.connectionUrl("knowledge_owner") });
    await owner12.connect();
    try
    {
      await owner12.query(
        `WITH site AS (INSERT INTO source (application_id, tenant_id, kind, address, language)
         VALUES ('app', 'one', 'SITE', 'https://exemplo.test/', 'portuguese') RETURNING id),
       page AS (INSERT INTO document (application_id, tenant_id, source_id, address)
         SELECT 'app', 'one', id, 'https://exemplo.test/' FROM site RETURNING id)
       INSERT INTO document_version (application_id, tenant_id, document_id, number, text_hash, closed_at,
         confirmed_at, confirmed_by, guidance_digest)
       SELECT 'app', 'one', id, number, text_hash, closed_at, confirmed_at, confirmed_by, guidance_digest FROM page,
         (VALUES (1, 'h1', now(), now(), NULL, repeat('a', 64)), (2, 'h2', NULL, now(), 'person-a', NULL),
           (3, 'h3', now(), NULL, NULL, NULL))
           AS made (number, text_hash, closed_at, confirmed_at, confirmed_by, guidance_digest)`,
      );
      expect((await owner12.query(lookAt12)).rows).toEqual([{
        versions_that_wait: "1",
        versions_a_person_confirmed: "1",
        versions_the_guidance_allowed: "1",
        columns_to_drop: "3",
        migrations_to_forget: "1",
      }]);
      for (const time of ["first", "second"])
      {
        await owner12.query(backFrom12);
        expect((await owner12.query(lookAt12)).rows, time).toEqual([{
          versions_that_wait: "0",
          versions_a_person_confirmed: "0",
          versions_the_guidance_allowed: "0",
          columns_to_drop: "0",
          migrations_to_forget: "0",
        }]);
        expect((await owner12.query("SELECT text_hash FROM document_version ORDER BY number")).rows, time)
          .toEqual([{ text_hash: "h1" }, { text_hash: "h2" }]);
      }
    }
    finally
    {
      await owner12.end();
      await environment12.stop();
    }
  },
  300000,
);

it(
  "goes back from V15: what answers and what waits stay, what was refused goes, once and for all",
  async () =>
  {
    const lookAt15 = scriptOf("V15", "0-look.sql");
    const backFrom15 = scriptOf("V15", "1-columns.sql");
    const environment15 = await startDatabaseEnvironment("15");
    const owner15 = new pg.Client({ connectionString: environment15.connectionUrl("knowledge_owner") });
    await owner15.connect();
    try
    {
      await owner15.query(
        `WITH site AS (INSERT INTO source (platform_id, tenant_id, kind, address, language, next_check_at, site_has_sign_in)
         VALUES ('app', 'one', 'SITE', 'https://exemplo.test/', 'portuguese', NULL, true) RETURNING id),
       page AS (INSERT INTO document (platform_id, tenant_id, source_id, address)
         SELECT 'app', 'one', id, 'https://exemplo.test/' FROM site RETURNING id)
       INSERT INTO document_version (platform_id, tenant_id, document_id, number, text_hash, closed_at, confirmed_at,
         refused_at, refused_by)
       SELECT 'app', 'one', id, number, text_hash, closed_at, confirmed_at, refused_at, refused_by FROM page,
         (VALUES (1, 'answers', NULL, now(), NULL, NULL), (2, 'refused', now(), NULL, now(), 'person-a'),
           (3, 'refused too', now(), NULL, now(), NULL), (4, 'waits', now(), NULL, NULL, NULL))
           AS made (number, text_hash, closed_at, confirmed_at, refused_at, refused_by)`,
      );
      expect((await owner15.query(lookAt15)).rows).toEqual([{
        versions_a_person_refused: "2",
        sites_the_platform_reads: "1",
        columns_to_drop: "3",
        migrations_to_forget: "1",
      }]);
      for (const time of ["first", "second"])
      {
        await owner15.query(backFrom15);
        expect((await owner15.query(lookAt15)).rows, time).toEqual([{
          versions_a_person_refused: "0",
          sites_the_platform_reads: "0",
          columns_to_drop: "0",
          migrations_to_forget: "0",
        }]);
        expect((await owner15.query("SELECT text_hash FROM document_version ORDER BY number")).rows, time)
          .toEqual([{ text_hash: "answers" }, { text_hash: "waits" }]);
      }
      // One waits at a time again, by the index as V12 made it.
      await expect(owner15.query(
        `INSERT INTO document_version (platform_id, tenant_id, document_id, number, text_hash, closed_at, confirmed_at)
       SELECT 'app', 'one', id, 5, 'waits too', now(), NULL FROM document`,
      )).rejects.toThrow("document_version_waits_idx");
    }
    finally
    {
      await owner15.end();
      await environment15.stop();
    }
  },
  300000,
);

it(
  "goes back from V16 only when no source in use is off for an agent, once and for all",
  async () =>
  {
    const lookAt16 = scriptOf("V16", "0-look.sql");
    const backFrom16 = scriptOf("V16", "1-columns.sql");
    const environment16 = await startDatabaseEnvironment("16");
    const owner16 = new pg.Client({ connectionString: environment16.connectionUrl("knowledge_owner") });
    await owner16.connect();
    try
    {
      await owner16.query(
        `INSERT INTO source (platform_id, tenant_id, kind, address, language, agent_ids, except_agent_ids, removed_at)
         VALUES ('app', 'one', 'SITE', 'https://um.exemplo.test/', 'portuguese', NULL, '{b}', NULL),
           ('app', 'one', 'SITE', 'https://dois.exemplo.test/', 'portuguese', '{}', '{}', NULL),
           ('app', 'one', 'SITE', 'https://tres.exemplo.test/', 'portuguese', '{a}', '{}', NULL),
           ('app', 'one', 'SITE', 'https://quatro.exemplo.test/', 'portuguese', '{}', '{}', now())`,
      );
      const counts = { sources_off_for_some_agent: "2", columns_to_drop: "1", migrations_to_forget: "1" };
      expect((await owner16.query(lookAt16)).rows).toEqual([counts]);
      await expect(owner16.query(backFrom16)).rejects.toThrow("2 sources are off for some agent");
      await owner16.query("ROLLBACK");
      expect((await owner16.query(lookAt16)).rows).toEqual([counts]);
      await owner16.query(
        "UPDATE source SET agent_ids = NULL, except_agent_ids = '{}' WHERE removed_at IS NULL AND agent_ids IS DISTINCT FROM '{a}'",
      );
      for (const time of ["first", "second"])
      {
        await owner16.query(backFrom16);
        expect((await owner16.query(lookAt16)).rows, time).toEqual([{
          sources_off_for_some_agent: "0",
          columns_to_drop: "0",
          migrations_to_forget: "0",
        }]);
      }
      expect((await owner16.query("SELECT agent_ids FROM source WHERE agent_ids IS NOT NULL")).rows)
        .toEqual([{ agent_ids: ["a"] }]);
      // V14's rule is back: an empty list is refused for a site too.
      await expect(owner16.query("UPDATE source SET agent_ids = '{}'")).rejects.toThrow(
        "source_agent_ids_check",
      );
    }
    finally
    {
      await owner16.end();
      await environment16.stop();
    }
  },
  300000,
);

it(
  "goes back from V17 only when no source, in use or removed, is for the team only, once and for all",
  async () =>
  {
    const lookAt17 = scriptOf("V17", "0-look.sql");
    const backFrom17 = scriptOf("V17", "1-columns.sql");
    const environment17 = await startDatabaseEnvironment("17");
    const owner17 = new pg.Client({ connectionString: environment17.connectionUrl("knowledge_owner") });
    await owner17.connect();
    try
    {
      await owner17.query(
        `INSERT INTO source (platform_id, tenant_id, kind, address, language, team_only, removed_at)
         VALUES ('app', 'one', 'SITE', 'https://um.exemplo.test/', 'portuguese', true, NULL),
           ('app', 'one', 'SITE', 'https://dois.exemplo.test/', 'portuguese', false, NULL),
           ('app', 'one', 'SITE', 'https://tres.exemplo.test/', 'portuguese', true, now())`,
      );
      // The one that was removed counts too: its corrections outlive it, with its limit.
      const counts = { sources_for_the_team_only: "2", columns_to_drop: "1", migrations_to_forget: "1" };
      expect((await owner17.query(lookAt17)).rows).toEqual([counts]);
      await expect(owner17.query(backFrom17)).rejects.toThrow("2 sources are for the team only");
      await owner17.query("ROLLBACK");
      expect((await owner17.query(lookAt17)).rows).toEqual([counts]);
      await owner17.query("UPDATE source SET team_only = false");
      for (const time of ["first", "second"])
      {
        await owner17.query(backFrom17);
        expect((await owner17.query(lookAt17)).rows, time).toEqual([{
          sources_for_the_team_only: "0",
          columns_to_drop: "0",
          migrations_to_forget: "0",
        }]);
      }
      expect((await owner17.query("SELECT count(*) AS sources FROM source")).rows).toEqual([{
        sources: "3",
      }]);
    }
    finally
    {
      await owner17.end();
      await environment17.stop();
    }
  },
  300000,
);

it("goes back from V18 by dropping the table of the rounds, once and for all", async () =>
{
  const lookAt18 = scriptOf("V18", "0-look.sql");
  const backFrom18 = scriptOf("V18", "1-table.sql");
  const environment18 = await startDatabaseEnvironment("18");
  const owner18 = new pg.Client({ connectionString: environment18.connectionUrl("knowledge_owner") });
  await owner18.connect();
  try
  {
    const site = await owner18.query<SiteIdRow>(
      `INSERT INTO source (platform_id, tenant_id, kind, address, language)
       VALUES ('app', 'one', 'SITE', 'https://um.exemplo.test/', 'portuguese') RETURNING id`,
    );
    await owner18.query(
      `INSERT INTO site_address (platform_id, tenant_id, source_id, address, group_key, depth)
       VALUES ('app', 'one', $1, 'https://um.exemplo.test/', 'https://um.exemplo.test/', 0)`,
      [site.rows[0]?.id],
    );
    expect((await owner18.query(lookAt18)).rows).toEqual([
      { tables_to_drop: "1", sites_in_a_round: "1", migrations_to_forget: "1" },
    ]);
    for (const time of ["first", "second"])
    {
      await owner18.query(backFrom18);
      expect((await owner18.query(lookAt18)).rows, time).toEqual([
        { tables_to_drop: "0", sites_in_a_round: "0", migrations_to_forget: "0" },
      ]);
    }
    expect((await owner18.query("SELECT count(*) AS sources FROM source")).rows).toEqual([{ sources: "1" }]);
  }
  finally
  {
    await owner18.end();
    await environment18.stop();
  }
}, 300000);

it(
  "goes back from V19 by deleting what people kept first, so that none of it becomes the customer's",
  async () =>
  {
    const lookAt19 = scriptOf("V19", "0-look.sql");
    const backFrom19 = scriptOf("V19", "1-owner.sql");
    const environment19 = await startDatabaseEnvironment("19");
    const owner19 = new pg.Client({ connectionString: environment19.connectionUrl("knowledge_owner") });
    await owner19.connect();
    // How the version before adds a source, which also has to work while V19 is in place.
    const addAsBefore = () =>
      owner19.query(
        `INSERT INTO source (platform_id, tenant_id, kind, address, language)
       VALUES ('app', 'one', 'SITE', 'https://um.exemplo.test/', 'portuguese')
       ON CONFLICT (platform_id, tenant_id, kind, address) DO NOTHING`,
      );
    try
    {
      expect((await addAsBefore()).rowCount).toBe(1);
      expect((await addAsBefore()).rowCount).toBe(0);
      await owner19.query(
        `INSERT INTO source (platform_id, tenant_id, kind, address, language, owner_id) VALUES
       ('app', 'one', 'SITE', 'https://dois.exemplo.test/', 'portuguese', '00000000-0000-4000-8000-000000000001'),
       ('app', 'one', 'SITE', 'https://tres.exemplo.test/', 'portuguese', '00000000-0000-4000-8000-000000000002'),
       ('app', 'one', 'FILE', 'contrato.pdf', 'portuguese', '00000000-0000-4000-8000-000000000002')`,
      );
      expect((await owner19.query(lookAt19)).rows).toEqual([{
        sources_to_delete: "3",
        people_and_groups_that_lose_them: "2",
        columns_to_drop: "1",
        migrations_to_forget: "1",
      }]);
      for (const time of ["first", "second"])
      {
        await owner19.query(backFrom19);
        expect((await owner19.query(lookAt19)).rows, time).toEqual([{
          sources_to_delete: "0",
          people_and_groups_that_lose_them: "0",
          columns_to_drop: "0",
          migrations_to_forget: "0",
        }]);
      }
      expect((await owner19.query("SELECT kind, address FROM source")).rows).toEqual([
        { kind: "SITE", address: "https://um.exemplo.test/" },
      ]);
      expect((await addAsBefore()).rowCount).toBe(0);
      expect(
        (await owner19.query(
          `SELECT qual LIKE '%owner%' AS named FROM pg_policies
       WHERE schemaname = 'services_knowledge' AND tablename = 'source' AND policyname = 'tenant_isolation'`,
        )).rows,
      ).toEqual([{ named: false }]);
    }
    finally
    {
      await owner19.end();
      await environment19.stop();
    }
  },
  300000,
);

it(
  "goes back from V20 by deleting what is kept at an address that another source has, never the customer's",
  async () =>
  {
    const lookAt20 = scriptOf("V20", "0-look.sql");
    const backFrom20 = scriptOf("V20", "1-index.sql");
    const environment20 = await startDatabaseEnvironment("20");
    const owner20 = new pg.Client({ connectionString: environment20.connectionUrl("knowledge_owner") });
    await owner20.connect();
    try
    {
      await owner20.query(
        `INSERT INTO source (platform_id, tenant_id, kind, address, language, owner_id) VALUES
       ('app', 'one', 'SITE', 'https://um.exemplo.test/', 'portuguese', NULL),
       ('app', 'one', 'SITE', 'https://um.exemplo.test/', 'portuguese', '00000000-0000-4000-8000-000000000001'),
       ('app', 'one', 'FILE', 'contrato.pdf', 'portuguese', '00000000-0000-4000-8000-000000000001'),
       ('app', 'one', 'FILE', 'contrato.pdf', 'portuguese', '00000000-0000-4000-8000-000000000002'),
       ('app', 'one', 'FILE', 'exame.pdf', 'portuguese', '00000000-0000-4000-8000-000000000002')`,
      );
      expect((await owner20.query(lookAt20)).rows).toEqual([
        { sources_to_delete: "3", indexes_to_make: "1", migrations_to_forget: "1" },
      ]);
      for (const time of ["first", "second"])
      {
        await owner20.query(backFrom20);
        expect((await owner20.query(lookAt20)).rows, time).toEqual([
          { sources_to_delete: "0", indexes_to_make: "0", migrations_to_forget: "0" },
        ]);
      }
      expect((await owner20.query("SELECT address, owner_id FROM source ORDER BY address")).rows).toEqual([
        { address: "exame.pdf", owner_id: "00000000-0000-4000-8000-000000000002" },
        { address: "https://um.exemplo.test/", owner_id: null },
      ]);
    }
    finally
    {
      await owner20.end();
      await environment20.stop();
    }
  },
  300000,
);
