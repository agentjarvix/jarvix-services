import { CamelCasePlugin, Kysely, PostgresDialect } from "kysely";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { SiteNotKeptError } from "../../../src/domain/exceptions/site-not-kept-error.ts";
import { SiteTakenError } from "../../../src/domain/exceptions/site-taken-error.ts";
import type {
  KnowledgeScope,
  PageDecision,
  SavedSitePage,
  SiteToKeep,
} from "../../../src/domain/repositories/i-knowledge-repository.ts";
import type { DB } from "../../../src/infrastructure/postgresql/generated/database.ts";
import { PostgreSqlKnowledge } from "../../../src/infrastructure/postgresql/knowledge/postgresql-knowledge.ts";
import { sitePage } from "../../../src/infrastructure/web/site-page.ts";
import { type DatabaseEnvironment, startDatabaseEnvironment } from "../support/database-environment.ts";

/** The pages of a site that the platform reads, on the real store. Every text is made up. */
const url = "https://sistema.exemplo.test/aluno?tela=3";
const digest = "b".repeat(64);
const eight = "A secretaria abre às oito.";
const nine = "A secretaria abre às nove.";

let environment: DatabaseEnvironment;
let database: Kysely<DB>;
let owner: pg.Pool;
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
  owner = new pg.Pool({ connectionString: environment.connectionUrl("knowledge_owner") });
  store = new PostgreSqlKnowledge(database);
}, 300000);

afterAll(async () =>
{
  await database.destroy();
  await owner.end();
  await environment.stop();
}, 300000);

function newScope(): KnowledgeScope
{
  return { platformId: "app", tenantId: `tenant-${randomUUID()}` };
}

function siteWith(changes: Partial<SiteToKeep> = {}): SiteToKeep
{
  return {
    siteId: randomUUID(),
    address: "https://sistema.exemplo.test/",
    language: "portuguese",
    hasSignIn: true,
    ...changes,
  };
}

function keep(
  scope: KnowledgeScope,
  siteId: string,
  text: string,
  guidance: string | null = null,
): Promise<SavedSitePage>
{
  return store.keepSitePage(scope, siteId, sitePage({ url, title: "Aluno", text }), guidance);
}

async function answers(scope: KnowledgeScope): Promise<readonly string[]>
{
  return (await store.search(scope, "secretaria abre", 5)).map(({ text }) => text);
}

async function waiting(scope: KnowledgeScope, siteId: string): Promise<readonly string[]>
{
  return (await store.listWaiting(scope, siteId)).map(({ text }) => text);
}

async function decide(
  scope: KnowledgeScope,
  versionId: string,
  decision: PageDecision,
  personId = "person-a",
): Promise<boolean>
{
  const [decided] = await store.decideVersions(scope, [versionId], decision, personId);
  expect(decided?.versionId).toBe(versionId);
  return decided?.superseded === false;
}

it("keeps a site under the platform's id, and this service never reads it", async () =>
{
  const scope = newScope();
  for (const hasSignIn of [true, false])
  {
    const site = siteWith({ hasSignIn, address: `https://${String(hasSignIn)}.exemplo.test/` });
    await store.keepSite(scope, site);
    expect(await store.checkNow(scope, site.siteId)).toBe(false);
    // Not even by a mistake of the code: the database refuses it a next check.
    await expect(owner.query("UPDATE source SET next_check_at = now() WHERE id = $1", [site.siteId]))
      .rejects.toThrow("source_site_read_by_platform");
  }
  expect((await store.listSources(scope)).map(({ nextCheckAt }) => nextCheckAt)).toEqual([null, null]);
});

it("asks a person about a page behind a sign-in, and never about one of a public site", async () =>
{
  const scope = newScope();
  const site = siteWith();
  await store.keepSite(scope, site);
  const saved = await keep(scope, site.siteId, eight);
  expect(saved).toMatchObject({ state: "WAITS", changed: true });
  expect(await answers(scope)).toEqual([]);
  expect(await decide(scope, saved.versionId, "CONFIRMED")).toBe(true);
  expect(await answers(scope)).toEqual([eight]);
  expect(await keep(scope, site.siteId, eight)).toEqual({ ...saved, state: "ANSWERS", changed: false });

  // The guidance allows it, by its digest.
  expect(await keep(scope, site.siteId, nine, digest)).toMatchObject({ state: "ANSWERS", changed: true });
  expect(await answers(scope)).toEqual([nine]);

  const open = newScope();
  const publicSite = siteWith({ hasSignIn: false });
  await store.keepSite(open, publicSite);
  const published = await keep(open, publicSite.siteId, eight);
  expect(published).toMatchObject({ state: "ANSWERS", changed: true });
  expect(await answers(open)).toEqual([eight]);
  const { rows } = await owner.query(
    "SELECT confirmed_by, guidance_digest, confirmed_at IS NOT NULL AS has_date FROM document_version WHERE id = $1",
    [published.versionId],
  );
  expect(rows).toEqual([{ confirmed_by: null, guidance_digest: null, has_date: true }]);
});

it("never answers with a refused page, goes on with the one before, and asks again only when it changes", async () =>
{
  const scope = newScope();
  const site = siteWith();
  await store.keepSite(scope, site);
  const first = await keep(scope, site.siteId, eight);
  await decide(scope, first.versionId, "CONFIRMED");
  const second = await keep(scope, site.siteId, nine);
  expect(await decide(scope, second.versionId, "REFUSED")).toBe(true);
  expect(await answers(scope)).toEqual([eight]);
  expect(await waiting(scope, site.siteId)).toEqual([]);

  // The same text asks nobody, neither when the guidance would allow it.
  for (const guidance of [null, digest])
  {
    expect(await keep(scope, site.siteId, nine, guidance)).toEqual({
      versionId: second.versionId,
      state: "REFUSED",
      changed: false,
    });
  }
  expect(await answers(scope)).toEqual([eight]);
  const third = await keep(scope, site.siteId, "A secretaria abre às dez.");
  expect(third.state).toBe("WAITS");
  expect(await waiting(scope, site.siteId)).toEqual(["A secretaria abre às dez."]);
  // The page says again what was refused: what waited is not what it says any more.
  expect((await keep(scope, site.siteId, nine)).state).toBe("REFUSED");
  expect(await waiting(scope, site.siteId)).toEqual([]);
  expect(await decide(scope, third.versionId, "CONFIRMED")).toBe(false);
  expect(await answers(scope)).toEqual([eight]);
});

it("takes the same decision twice, and says when a page no longer waited", async () =>
{
  const scope = newScope();
  const site = siteWith();
  await store.keepSite(scope, site);
  const refused = await keep(scope, site.siteId, eight);
  await decide(scope, refused.versionId, "REFUSED");
  expect(await decide(scope, refused.versionId, "REFUSED", "person-b")).toBe(true);
  expect(await decide(scope, refused.versionId, "CONFIRMED", "person-b")).toBe(false);
  expect(await answers(scope)).toEqual([]);
  const decidedBy = async (): Promise<unknown> =>
    (await owner.query(
      "SELECT refused_by, refused_at IS NOT NULL AS refused FROM document_version WHERE id = $1",
      [
        refused.versionId,
      ],
    )).rows;
  expect(await decidedBy()).toEqual([{ refused_by: "person-a", refused: true }]);

  // Another reading took its place, and an id that is of nobody: each has its own answer, in the order asked.
  const old = await keep(scope, site.siteId, nine);
  const now = await keep(scope, site.siteId, "A secretaria abre às dez.");
  const unknown = randomUUID();
  expect(await store.decideVersions(scope, [old.versionId, now.versionId, unknown], "CONFIRMED", "person-a"))
    .toEqual([
      { versionId: old.versionId, superseded: true },
      { versionId: now.versionId, superseded: false },
      { versionId: unknown, superseded: true },
    ]);
  expect(await decide(scope, now.versionId, "REFUSED")).toBe(false);
  expect(await answers(scope)).toEqual(["A secretaria abre às dez."]);

  // Erasing the person takes the name, and the refusal stays.
  expect(await store.erasePerson(scope, "person-a")).toBe(2);
  expect(await decidedBy()).toEqual([{ refused_by: null, refused: true }]);
  expect((await keep(scope, site.siteId, eight)).state).toBe("REFUSED");
});

it("takes pages only for a site of the platform that is there, of the same tenant", async () =>
{
  const scope = newScope();
  const site = siteWith();
  await store.keepSite(scope, site);
  const saved = await keep(scope, site.siteId, eight);
  const other = newScope();
  await expect(keep(other, site.siteId, eight)).rejects.toThrow(SiteNotKeptError);
  expect(await waiting(other, site.siteId)).toEqual([]);
  expect(await decide(other, saved.versionId, "CONFIRMED")).toBe(false);
  await expect(keep(scope, randomUUID(), eight)).rejects.toThrow(SiteNotKeptError);
  const read = await store.addSource(scope, {
    kind: "SITE",
    address: "https://publico.exemplo.test/",
    language: "portuguese",
  });
  await expect(keep(scope, read, eight)).rejects.toThrow(SiteNotKeptError);
  await expect(store.keepSite(scope, siteWith({ siteId: read }))).rejects.toThrow(SiteTakenError);
  await store.removeSource(scope, site.siteId);
  await expect(keep(scope, site.siteId, eight)).rejects.toThrow(SiteNotKeptError);
  expect(await decide(scope, saved.versionId, "CONFIRMED")).toBe(false);
});

it("changes the address, the language and the sign-in of a site, and keeps its pages and its agents", async () =>
{
  const scope = newScope();
  const site = siteWith({ agentIds: ["agent-a"] });
  await store.keepSite(scope, site);
  const saved = await keep(scope, site.siteId, eight);
  await decide(scope, saved.versionId, "CONFIRMED");
  const { agentIds: _, ...again } = site;
  await store.keepSite(scope, {
    ...again,
    address: "https://novo.exemplo.test/",
    language: "english",
    hasSignIn: false,
  });
  expect(await store.listSources(scope)).toMatchObject([{
    id: site.siteId,
    address: "https://novo.exemplo.test/",
    language: "english",
    agentIds: ["agent-a"],
    nextCheckAt: null,
  }]);
  expect((await keep(scope, site.siteId, nine)).state).toBe("ANSWERS");
});

it("stops answering with the pages of the old address when a site goes to another origin, and only then", async () =>
{
  const scope = newScope();
  const site = siteWith();
  await store.keepSite(scope, site);
  const saved = await keep(scope, site.siteId, eight);
  await decide(scope, saved.versionId, "CONFIRMED");
  await keep(scope, site.siteId, nine);
  // Another language and another path of the same origin leave the pages where they are, and the search finds them.
  await store.keepSite(scope, { ...site, address: `${site.address}aluno`, language: "english" });
  expect(await answers(scope)).toEqual([eight]);
  expect(await waiting(scope, site.siteId)).toEqual([nine]);
  await store.keepSite(scope, { ...site, address: "https://novo.exemplo.test/" });
  expect(await answers(scope)).toEqual([]);
  expect(await waiting(scope, site.siteId)).toEqual([]);
});

it("stops answering with a page that left the site, and asks nobody about it", async () =>
{
  const scope = newScope();
  const site = siteWith();
  await store.keepSite(scope, site);
  const first = await keep(scope, site.siteId, eight);
  await decide(scope, first.versionId, "CONFIRMED");
  const refused = await keep(scope, site.siteId, "A secretaria abre às sete.");
  await decide(scope, refused.versionId, "REFUSED");
  const second = await keep(scope, site.siteId, nine);
  expect(await store.forgetSitePage(scope, site.siteId, `${url}&outra`)).toBe(false);
  expect(await answers(scope)).toEqual([eight]);
  expect(await store.forgetSitePage(scope, site.siteId, url)).toBe(true);
  expect(await answers(scope)).toEqual([]);
  expect(await waiting(scope, site.siteId)).toEqual([]);
  expect(await decide(scope, second.versionId, "CONFIRMED")).toBe(false);
  expect(await store.forgetSitePage(scope, site.siteId, url)).toBe(false);

  // It comes back: what the person said of each text still holds, and any other text waits.
  expect((await keep(scope, site.siteId, "A secretaria abre às sete.")).state).toBe("REFUSED");
  expect(await keep(scope, site.siteId, eight)).toMatchObject({
    versionId: first.versionId,
    state: "ANSWERS",
  });
  expect(await answers(scope)).toEqual([eight]);
  expect((await keep(scope, site.siteId, nine)).state).toBe("WAITS");
  await expect(store.forgetSitePage(newScope(), site.siteId, url)).rejects.toThrow(SiteNotKeptError);
  expect(await answers(scope)).toEqual([eight]);
});

it("gives the address of a removed site to another one, and never the one of a site in use", async () =>
{
  const scope = newScope();
  const site = siteWith();
  await store.keepSite(scope, site);
  const saved = await keep(scope, site.siteId, eight);
  await decide(scope, saved.versionId, "CONFIRMED");
  const second = siteWith();
  await expect(store.keepSite(scope, second)).rejects.toThrow(SiteTakenError);
  await store.removeSource(scope, site.siteId);
  await store.keepSite(scope, second);
  expect(await answers(scope)).toEqual([]);
  // The first one cannot come back while the second has the address, and then comes back with nothing that it said.
  await expect(store.keepSite(scope, site)).rejects.toThrow(SiteTakenError);
  await store.removeSource(scope, second.siteId);
  await store.keepSite(scope, site);
  expect(await answers(scope)).toEqual([]);
  expect((await keep(scope, site.siteId, eight)).state).toBe("WAITS");

  // A site that this service reads takes the address of a removed one, under an id of its own.
  await store.removeSource(scope, site.siteId);
  const read = await store.addSource(scope, { kind: "SITE", address: site.address, language: "portuguese" });
  expect([site.siteId, second.siteId]).not.toContain(read);
  expect((await store.listSources(scope)).filter(({ removed }) => !removed)).toMatchObject([{
    id: read,
    address: site.address,
  }]);
  expect(await store.checkNow(scope, read)).toBe(true);
});

it("refuses in the database a refused reading that answers, and a name with no refusal", async () =>
{
  const scope = newScope();
  const site = siteWith();
  await store.keepSite(scope, site);
  const saved = await keep(scope, site.siteId, eight, digest);
  const change = (columns: string): Promise<unknown> =>
    owner.query(`UPDATE document_version SET ${columns} WHERE id = $1`, [saved.versionId]);
  await expect(change("refused_at = now()")).rejects.toThrow("document_version_refused_closed");
  await expect(change("refused_by = 'person-a'")).rejects.toThrow("document_version_refused_by_someone");
});
