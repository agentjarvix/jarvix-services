import { CamelCasePlugin, Kysely, PostgresDialect } from "kysely";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PassageNotInVersionError } from "../../../src/domain/exceptions/passage-not-in-version-error.ts";
import type {
  KnowledgeScope,
  SavedVersion,
  VersionToSave,
} from "../../../src/domain/repositories/i-knowledge-repository.ts";
import type { DB } from "../../../src/infrastructure/postgresql/generated/database.ts";
import {
  PostgreSqlKnowledge,
} from "../../../src/infrastructure/postgresql/knowledge/postgresql-knowledge.ts";
import { type DatabaseEnvironment, startDatabaseEnvironment } from "../support/database-environment.ts";

/** What was read behind a sign-in, and answers only after somebody confirms it. Every text is made up. */
let environment: DatabaseEnvironment;
let database: Kysely<DB>;
let store: PostgreSqlKnowledge;
let owner: pg.Pool;

beforeAll(async () =>
{
  environment = await startDatabaseEnvironment();
  database = new Kysely<DB>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: environment.connectionUrl("knowledge") }),
    }),
    plugins: [new CamelCasePlugin()],
  });
  store = new PostgreSqlKnowledge(database);
  owner = new pg.Pool({ connectionString: environment.connectionUrl("knowledge_owner") });
}, 300000);

afterAll(async () =>
{
  await database.destroy();
  await owner.end();
  await environment.stop();
}, 300000);

const address = "https://sistema.exemplo.test/horarios";
const waits = { kind: "WAITS" } as const;
const digest = "a".repeat(64);

function newScope(): KnowledgeScope
{
  return { platformId: "app", tenantId: `tenant-${randomUUID()}` };
}

function siteOf(scope: KnowledgeScope): Promise<string>
{
  return store.addSource(scope, { kind: "SITE", address, language: "portuguese" });
}

/** A reading of the page that says this, a passage in each line. */
function read(
  scope: KnowledgeScope,
  sourceId: string,
  text: string,
  confirmation?: VersionToSave["confirmation"],
): Promise<SavedVersion>
{
  return store.saveVersion(scope, {
    sourceId,
    address,
    title: text,
    textHash: text,
    scanned: false,
    passages: text.split("\n").map((line, index) => ({
      path: `p-${String(index + 1)}`,
      parentPath: null,
      heading: null,
      text: line,
      scanned: false,
    })),
    ...(confirmation === undefined ? {} : { confirmation }),
  });
}

/** What answers to a question about the opening hours. */
async function answers(scope: KnowledgeScope): Promise<readonly string[]>
{
  return (await store.search(scope, "secretaria abre", 5)).map(({ text }) => text);
}

async function waiting(scope: KnowledgeScope, sourceId: string): Promise<readonly string[]>
{
  return (await store.listWaiting(scope, sourceId)).map(({ text }) => text);
}

/** How many of these are confirmed after the person says so. */
async function confirm(
  scope: KnowledgeScope,
  versionIds: readonly string[],
  personId: string,
): Promise<number>
{
  const decided = await store.decideVersions(scope, versionIds, "CONFIRMED", personId);
  return decided.filter(({ superseded }) => !superseded).length;
}

it("answers with a page only after a person confirms it, and says who and when", async () =>
{
  const scope = newScope();
  const sourceId = await siteOf(scope);
  const saved = await read(scope, sourceId, "A secretaria abre às oito.", waits);
  const document = `d_${saved.documentId}`;
  expect(await answers(scope)).toEqual([]);
  expect(await store.read(scope, `${document}/p-1`)).toBeNull();
  expect(await store.readDocument(scope, document, null)).toBeNull();
  expect((await store.listDocuments(scope, sourceId, null)).documents).toEqual([]);
  expect(await store.listSources(scope)).toMatchObject([{ hasText: false }]);
  expect(await store.listWaiting(scope, sourceId)).toMatchObject([{
    versionId: saved.versionId,
    address,
    title: "A secretaria abre às oito.",
    text: "A secretaria abre às oito.",
    confirmedText: null,
  }]);

  expect(await confirm(scope, [saved.versionId], "person-a")).toBe(1);
  expect(await answers(scope)).toEqual(["A secretaria abre às oito."]);
  expect(await waiting(scope, sourceId)).toEqual([]);
  const { rows } = await owner.query(
    `SELECT confirmed_by, confirmed_at > fetched_at AS later, guidance_digest FROM document_version WHERE id = $1`,
    [saved.versionId],
  );
  expect(rows).toEqual([{ confirmed_by: "person-a", later: true, guidance_digest: null }]);
  // Confirmed again, it is as the person says, and who did it stays.
  expect(await confirm(scope, [saved.versionId], "person-b")).toBe(1);
  expect(
    (await owner.query("SELECT confirmed_by FROM document_version WHERE id = $1", [saved.versionId])).rows,
  )
    .toEqual([{ confirmed_by: "person-a" }]);
});

it("goes on answering with what was confirmed while a new reading waits, and only the newest one waits", async () =>
{
  const scope = newScope();
  const sourceId = await siteOf(scope);
  const first = await read(scope, sourceId, "A secretaria abre às oito.", waits);
  await confirm(scope, [first.versionId], "person-a");
  const second = await read(scope, sourceId, "A secretaria abre às nove.", waits);
  expect(await answers(scope)).toEqual(["A secretaria abre às oito."]);
  expect((await store.listDocuments(scope, sourceId, null)).documents).toMatchObject([
    { title: "A secretaria abre às oito.", version: 1 },
  ]);
  // The same text read again is the same reading, with the same id for whoever has the list open.
  expect(await read(scope, sourceId, "A secretaria abre às nove.", waits)).toEqual({
    ...second,
    changed: false,
  });
  const third = await read(scope, sourceId, "A secretaria abre às dez.", waits);
  expect(await waiting(scope, sourceId)).toEqual(["A secretaria abre às dez."]);
  // The list that a person has open may name one that is gone.
  expect(await confirm(scope, [second.versionId], "person-a")).toBe(0);
  expect(await confirm(scope, [second.versionId, third.versionId], "person-a")).toBe(1);
  expect(await answers(scope)).toEqual(["A secretaria abre às dez."]);
});

it("asks nobody any more when the page says again what was confirmed", async () =>
{
  const scope = newScope();
  const sourceId = await siteOf(scope);
  const first = await read(scope, sourceId, "A secretaria abre às oito.", waits);
  await confirm(scope, [first.versionId], "person-a");
  await read(scope, sourceId, "A secretaria abre às nove.", waits);
  expect(await read(scope, sourceId, "A secretaria abre às oito.", waits)).toMatchObject({
    versionId: first.versionId,
    changed: false,
  });
  expect(await waiting(scope, sourceId)).toEqual([]);
  expect(await answers(scope)).toEqual(["A secretaria abre às oito."]);
});

it("answers at once with what the guidance allowed, by the digest of it, and with a public page", async () =>
{
  const scope = newScope();
  const sourceId = await siteOf(scope);
  await read(scope, sourceId, "A secretaria abre às oito.", waits);
  await read(scope, sourceId, "A secretaria abre às nove.", { kind: "GUIDANCE", digest });
  expect(await answers(scope)).toEqual(["A secretaria abre às nove."]);
  expect(await waiting(scope, sourceId)).toEqual([]);
  await read(scope, sourceId, "A secretaria abre às dez.");
  const { rows } = await owner.query(
    `SELECT v.text_hash, v.guidance_digest, v.confirmed_by, v.confirmed_at IS NOT NULL AS has_date
     FROM document_version v WHERE v.tenant_id = $1 ORDER BY v.number`,
    [scope.tenantId],
  );
  expect(rows).toEqual([
    { text_hash: "A secretaria abre às nove.", guidance_digest: digest, confirmed_by: null, has_date: true },
    { text_hash: "A secretaria abre às dez.", guidance_digest: null, confirmed_by: null, has_date: true },
  ]);
});

it("never takes a reading that waits for an earlier version", async () =>
{
  const scope = newScope();
  const sourceId = await siteOf(scope);
  const saved = await read(scope, sourceId, "A secretaria abre às oito.\nO telefone é o do cartaz.", waits);
  const document = `d_${saved.documentId}`;
  const passage = { key: `${document}/p-1`, version: saved.version };
  await expect(store.addNote(scope, { text: "Abre às sete.", language: "portuguese", replaces: passage }))
    .rejects.toThrow(PassageNotInVersionError);
  expect(await store.recordUse(scope, "turn-1", [passage])).toBe(0);
  const cursor = Buffer.from(JSON.stringify({ version: saved.versionId, ordinal: 0 })).toString("base64url");
  expect(await store.readDocument(scope, document, cursor)).toBeNull();

  await confirm(scope, [saved.versionId], "person-a");
  await store.addNote(scope, { text: "Abre às sete.", language: "portuguese", replaces: passage });
  expect(await store.recordUse(scope, "turn-1", [passage])).toBe(1);
  expect((await store.readDocument(scope, document, cursor))?.passages).toMatchObject([
    { text: "O telefone é o do cartaz." },
  ]);
});

it("shows and confirms only what is of the tenant, and of a source that was not removed", async () =>
{
  const scope = newScope();
  const sourceId = await siteOf(scope);
  const saved = await read(scope, sourceId, "A secretaria abre às oito.", waits);
  const other = newScope();
  expect(await waiting(other, sourceId)).toEqual([]);
  expect(await confirm(other, [saved.versionId], "person-a")).toBe(0);
  await store.removeSource(scope, sourceId);
  expect(await waiting(scope, sourceId)).toEqual([]);
  expect(await confirm(scope, [saved.versionId], "person-a")).toBe(0);
  // Added again, it answers and asks only with what is read from now on.
  await siteOf(scope);
  expect(await waiting(scope, sourceId)).toEqual([]);
  expect(await answers(scope)).toEqual([]);
});

it("takes the name of an erased person from what they confirmed, which goes on answering", async () =>
{
  const scope = newScope();
  const saved = await read(scope, await siteOf(scope), "A secretaria abre às oito.", waits);
  await confirm(scope, [saved.versionId], "person-a");
  expect(await store.erasePerson(scope, "person-b")).toBe(0);
  expect(await store.erasePerson(scope, "person-a")).toBe(1);
  expect(await store.erasePerson(scope, "person-a")).toBe(0);
  expect(await answers(scope)).toEqual(["A secretaria abre às oito."]);
  const { rows } = await owner.query(
    "SELECT confirmed_by, confirmed_at IS NOT NULL AS has_date FROM document_version WHERE id = $1",
    [saved.versionId],
  );
  expect(rows).toEqual([{ confirmed_by: null, has_date: true }]);
});

it("shows the whole of a long reading and of what answers meanwhile, the oldest first, of one source", async () =>
{
  const scope = newScope();
  const sourceId = await siteOf(scope);
  const long = `${"a".repeat(2000)}\n${"b".repeat(2000)}`;
  const first = await read(scope, sourceId, long, waits);
  await confirm(scope, [first.versionId], "person-a");
  await read(scope, sourceId, `${long}\nmais`, waits);
  await store.saveVersion(scope, {
    sourceId,
    address: `${address}#outra`,
    title: null,
    textHash: "outra",
    scanned: false,
    passages: [{ path: "p-1", parentPath: null, heading: null, text: "outra", scanned: false }],
    confirmation: waits,
  });
  expect(await store.listWaiting(scope, sourceId)).toMatchObject([
    { address, text: `${long}\nmais`, confirmedText: long },
    { address: `${address}#outra`, title: null, text: "outra", confirmedText: null },
  ]);
  const other = await store.addSource(scope, {
    kind: "SITE",
    address: "https://outro.exemplo.test/",
    language: "portuguese",
  });
  expect(await waiting(scope, other)).toEqual([]);
});

it("refuses in the database a reading that waits and answers, and one with two reasons to answer", async () =>
{
  const scope = newScope();
  const saved = await read(scope, await siteOf(scope), "A secretaria abre às oito.");
  const change = (columns: string): Promise<unknown> =>
    owner.query(`UPDATE document_version SET ${columns} WHERE id = $1`, [saved.versionId]);
  await expect(change("confirmed_at = NULL")).rejects.toThrow("document_version_waits_closed");
  await expect(change(`confirmed_by = 'person-a', guidance_digest = '${digest}'`)).rejects.toThrow(
    "document_version_one_confirmation",
  );
  await expect(change("guidance_digest = 'the guidance itself'")).rejects.toThrow(
    "document_version_guidance_digest_check",
  );
});
