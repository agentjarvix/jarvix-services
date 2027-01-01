import { CamelCasePlugin, Kysely, PostgresDialect } from "kysely";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { ReplacedPassage } from "../../../src/domain/entities/passage.ts";
import type {
  KnowledgeScope,
  SavedVersion,
  VersionToSave,
} from "../../../src/domain/repositories/i-knowledge-repository.ts";
import type { DB } from "../../../src/infrastructure/postgresql/generated/database.ts";
import {
  PostgreSqlKnowledge,
} from "../../../src/infrastructure/postgresql/knowledge/postgresql-knowledge.ts";
import type { RawSection } from "../../../src/infrastructure/web/html-sections.ts";
import { passagesOf } from "../../../src/infrastructure/web/page-passages.ts";
import { type DatabaseEnvironment, startDatabaseEnvironment } from "../support/database-environment.ts";

/** The owner's correction goes with the text it corrects when the headings of the page change. Every text is made up. */
let environment: DatabaseEnvironment;
let database: Kysely<DB>;
let store: PostgreSqlKnowledge;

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
}, 300000);

afterAll(async () =>
{
  await database.destroy();
  await environment.stop();
}, 300000);

const address = "https://salao.test/precos";
const price = "Custa cinquenta reais e dura uma hora.";

/** A heading of the page with one paragraph under it, or with none. */
function section(heading: string, text?: string, level = 2): RawSection
{
  return { heading, level, paragraphs: text === undefined ? [] : [text] };
}

function newScope(): KnowledgeScope
{
  return { platformId: "app", tenantId: `tenant-${randomUUID()}` };
}

function siteOf(scope: KnowledgeScope): Promise<string>
{
  return store.addSource(scope, { kind: "SITE", address, language: "portuguese" });
}

/** Reads the page as a check does, with the passages that the page's own reader makes. */
function read(
  scope: KnowledgeScope,
  sourceId: string,
  sections: readonly RawSection[],
  confirmation?: VersionToSave["confirmation"],
): Promise<SavedVersion>
{
  return store.saveVersion(scope, {
    sourceId,
    address,
    title: "Preços",
    textHash: JSON.stringify(sections),
    scanned: false,
    passages: passagesOf(sections),
    ...(confirmation === undefined ? {} : { confirmation }),
  });
}

interface CorrectedPage
{
  readonly scope: KnowledgeScope;
  readonly site: string;
  readonly document: string;
  readonly noteId: string;
}

/** A page whose passage at this path the owner corrected in its first version. */
async function corrected(sections: readonly RawSection[], path: string): Promise<CorrectedPage>
{
  const scope = newScope();
  const site = await siteOf(scope);
  const { documentId } = await read(scope, site, sections);
  const document = `d_${documentId}`;
  const noteId = await store.addNote(scope, {
    text: "Agora são sessenta.",
    language: "portuguese",
    replaces: { key: `${document}/${path}`, version: 1 },
  });
  return { scope, site, document, noteId };
}

async function replacedBy({ noteId, scope }: CorrectedPage): Promise<ReplacedPassage | null | undefined>
{
  return (await store.listSources(scope)).find(({ id }) => id === noteId)?.replaces;
}

it("gives the correction with the price after the heading above it is renamed", async () =>
{
  const page = await corrected([section("Corte", price), section("Barba", "Trinta reais.")], "corte");
  await read(page.scope, page.site, [section("Corte feminino", price), section("Barba", "Trinta reais.")]);
  const key = `${page.document}/corte-feminino`;
  expect(await replacedBy(page)).toEqual({ key, version: 2, state: "SAME" });
  // None of the words of the question are in the note.
  const [note, passage] = await store.search(page.scope, "quanto custa o corte", 5);
  expect(note).toMatchObject({ text: "Agora são sessenta.", replaces: { key, state: "SAME" } });
  expect(passage).toMatchObject({ key, correctedBy: [{ sourceId: page.noteId }] });
  expect(await store.read(page.scope, key)).toMatchObject({ corrections: [{ text: "Agora são sessenta." }] });
  // Renamed once more, it goes again.
  await read(page.scope, page.site, [section("Cabelo", price)]);
  expect(await replacedBy(page)).toEqual({ key: `${page.document}/cabelo`, version: 3, state: "SAME" });
});

it("goes with the text when a heading further up is renamed, and when only its capitals change", async () =>
{
  const page = await corrected([section("Salão", undefined, 1), section("Corte", price)], "salao/corte");
  await read(page.scope, page.site, [section("Serviços", undefined, 1), section("Corte", price)]);
  const key = `${page.document}/servicos/corte`;
  expect(await replacedBy(page)).toEqual({ key, version: 2, state: "SAME" });
  await read(page.scope, page.site, [section("SERVIÇOS", undefined, 1), section("Corte", price)]);
  expect(await replacedBy(page)).toEqual({ key, version: 3, state: "SAME" });
});

it("stays where it was when the text changes too", async () =>
{
  const key = (page: CorrectedPage): string => `${page.document}/corte`;
  const renamed = await corrected([section("Corte", price)], "corte");
  await read(renamed.scope, renamed.site, [section("Corte feminino", "Custa setenta reais.")]);
  expect(await replacedBy(renamed)).toEqual({ key: key(renamed), version: 1, state: "GONE" });
  // The text changed first, and the owner has not seen it: the heading changes nothing of that.
  const changed = await corrected([section("Corte", price)], "corte");
  await read(changed.scope, changed.site, [section("Corte", "Custa setenta reais.")]);
  expect(await replacedBy(changed)).toEqual({ key: key(changed), version: 1, state: "CHANGED" });
  await read(changed.scope, changed.site, [section("Corte feminino", "Custa setenta reais.")]);
  expect(await replacedBy(changed)).toEqual({ key: key(changed), version: 1, state: "GONE" });
});

it("never goes to a text that was already under another heading, nor to one of two", async () =>
{
  const already = await corrected([section("Corte", price), section("Barba", price)], "corte");
  await read(already.scope, already.site, [section("Barba", price)]);
  expect((await replacedBy(already))?.state).toBe("GONE");
  const two = await corrected([section("Corte", price)], "corte");
  await read(two.scope, two.site, [section("Corte feminino", price), section("Corte masculino", price)]);
  expect((await replacedBy(two))?.state).toBe("GONE");
  // The heading is still there with another price: the correction is of that one.
  const kept = await corrected([section("Corte", price)], "corte");
  await read(kept.scope, kept.site, [section("Corte", "Setenta reais."), section("Corte infantil", price)]);
  expect(await replacedBy(kept)).toEqual({ key: `${kept.document}/corte`, version: 1, state: "CHANGED" });
});

it("goes with the text only once a person confirms the reading that renames the heading", async () =>
{
  const page = await corrected([section("Corte", price)], "corte");
  const renamed = [section("Corte feminino", price)];
  const before = { key: `${page.document}/corte`, version: 1, state: "SAME" };
  const refused = await read(page.scope, page.site, [section("Cabelo", price)], { kind: "WAITS" });
  await store.decideVersions(page.scope, [refused.versionId], "REFUSED", "person-a");
  expect(await replacedBy(page)).toEqual(before);
  const waiting = await read(page.scope, page.site, renamed, { kind: "WAITS" });
  expect(await replacedBy(page)).toEqual(before);
  await store.decideVersions(page.scope, [waiting.versionId], "CONFIRMED", "person-a");
  expect(await replacedBy(page)).toEqual({
    key: `${page.document}/corte-feminino`,
    version: waiting.version,
    state: "SAME",
  });
});

it("goes with the text when the site was removed and comes back with the heading renamed", async () =>
{
  const page = await corrected([section("Corte", price)], "corte");
  await store.removeSource(page.scope, page.site);
  expect((await replacedBy(page))?.state).toBe("GONE");
  expect(await siteOf(page.scope)).toBe(page.site);
  await read(page.scope, page.site, [section("Corte feminino", price)]);
  expect(await replacedBy(page)).toEqual({
    key: `${page.document}/corte-feminino`,
    version: 2,
    state: "SAME",
  });
});

it("changes only the corrections of that customer's document, and only which passage they correct", async () =>
{
  const sections = [section("Corte", price)];
  const [page, other] = [await corrected(sections, "corte"), await corrected(sections, "corte")];
  const untouched = await store.listSources(other.scope);
  const noteOf = async (): Promise<unknown> =>
  {
    const note = (await store.listSources(page.scope)).find(({ id }) => id === page.noteId);
    return { ...note, replaces: null };
  };
  const note = await noteOf();
  await read(page.scope, page.site, [section("Corte feminino", price)]);
  expect((await replacedBy(page))?.key).toBe(`${page.document}/corte-feminino`);
  expect(await noteOf()).toEqual(note);
  expect(await store.listSources(other.scope)).toEqual(untouched);
});
