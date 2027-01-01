import { CamelCasePlugin, Kysely, PostgresDialect } from "kysely";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { checkDueSources, checkSettings } from "../../../src/application/sources/check-pass.ts";
import {
  type ConversionLock,
  type FileDependencies,
  readFileSource,
} from "../../../src/application/sources/file-reader.ts";
import type { CrawlDependencies } from "../../../src/application/sources/site-crawler.ts";
import type { KnowledgeScope } from "../../../src/domain/repositories/i-knowledge-repository.ts";
import {
  filesLeftOutReason,
  notConvertedReason,
  problemReasons,
  tooManySheetsReason,
} from "../../../src/domain/services/problem-reasons.ts";
import {
  type PdfConversion,
  PdfConversionError,
} from "../../../src/infrastructure/docling/docling-pdf-conversion.ts";
import { wordContentType } from "../../../src/infrastructure/office/office-file.ts";
import { pageBreakMarker } from "../../../src/infrastructure/pdf/pdf-markdown.ts";
import type { DB } from "../../../src/infrastructure/postgresql/generated/database.ts";
import { PostgreSqlKnowledge } from "../../../src/infrastructure/postgresql/knowledge/postgresql-knowledge.ts";
import {
  conversionLockKey,
  PostgreSqlConversionLock,
} from "../../../src/infrastructure/postgresql/postgresql-conversion-lock.ts";
import { BrowserNotAvailableError } from "../../../src/infrastructure/web/browser-page-fetch.ts";
import { FetchRefusedError, type PublicFetchResult } from "../../../src/infrastructure/web/public-fetcher.ts";
import { sitePage } from "../../../src/infrastructure/web/site-page.ts";
import { spreadsheetOf, wordOf, zipOf } from "../../../test/support/zip.ts";
import { type DatabaseEnvironment, startDatabaseEnvironment } from "../support/database-environment.ts";

/** The reading of sites on the real store, with a web that is made up: every page and every address here is invented. */
const platformId = `app-${randomUUID()}`;
const home = "https://exemplo.test/";

interface FakePage
{
  readonly html?: string;
  readonly contentType?: string;
  readonly finalUrl?: string;
  readonly fails?: string;
  /** The site answers with this status and no page. */
  readonly status?: number;
  readonly body?: Buffer;
  /** How long the request takes, in the clock the test keeps. */
  readonly takesMs?: number;
}

/** A lock that is always free: one process, as most tests have. */
const freeLock: ConversionLock = { tryAcquire: () => Promise.resolve({ release: () => Promise.resolve() }) };

/** A web of made-up pages, and a clock that only moves when the test says or a request takes time. */
class FakeWeb
{
  public readonly pages = new Map<string, FakePage>();
  public readonly fetched: string[] = [];
  public readonly pauses: number[] = [];
  public time = Date.now() + 1000;
  public stop = false;
  /** Something to do when a page is asked for, before it is given: a second pass that comes in meanwhile. */
  public onFetch: (address: string) => Promise<void> = () => Promise.resolve();
  /** The pages the Web Browser draws, when the test turns it on; the addresses it was asked for are kept. */
  public browser = false;
  /** The Web Browser is full or away: it answers that it cannot take the page now. */
  public browserBusy = false;
  public readonly drawn = new Map<string, string>();
  public readonly rendered: string[] = [];

  public dependencies(): CrawlDependencies
  {
    return {
      fetchPage: async (address) =>
      {
        this.fetched.push(address);
        await this.onFetch(address);
        const page = this.pages.get(address);
        if (page === undefined) throw new FetchRefusedError("HTTP_STATUS", "The site answered 404", 404);
        if (page.fails !== undefined) throw new FetchRefusedError("NETWORK", page.fails);
        if (page.status !== undefined)
        {
          throw new FetchRefusedError("HTTP_STATUS", `The site answered ${String(page.status)}`, page.status);
        }
        this.time += page.takesMs ?? 0;
        const result: PublicFetchResult = {
          status: "OK",
          finalUrl: page.finalUrl ?? address,
          contentType: page.contentType ?? "text/html; charset=utf-8",
          body: page.body ?? Buffer.from(page.html ?? ""),
          etag: null,
          lastModified: null,
        };
        return result;
      },
      renderPage: this.browser
        ? (_scope, address) =>
        {
          this.rendered.push(address);
          if (this.browserBusy)
          {
            return Promise.reject(new BrowserNotAvailableError("The Web Browser had no place"));
          }
          const html = this.drawn.get(address);
          if (html === undefined)
          {
            return Promise.reject(new FetchRefusedError("NETWORK", "The browser has no page"));
          }
          const result: PublicFetchResult = {
            status: "OK",
            finalUrl: address,
            contentType: "text/html; charset=utf-8",
            body: Buffer.from(html),
            etag: null,
            lastModified: null,
          };
          return Promise.resolve(result);
        }
        : null,
      pause: (milliseconds) =>
      {
        this.pauses.push(milliseconds);
        this.time += milliseconds;
        return Promise.resolve();
      },
      now: () => this.time,
      stopped: () => this.stop,
    };
  }
}

function page(title: string, text: string, links: readonly string[], footer = "Rua das Flores, 10"): FakePage
{
  const menu = links.map((link) => `<a href="${link}">${link}</a>`).join(" ");
  return {
    html:
      `<html><head><title>${title}</title></head><body><nav>${menu}</nav><main><h1>${title}</h1><p>${text}</p></main><footer>${footer}</footer></body></html>`,
  };
}

/** The files of a made-up web, and a converter that gives what the test says and counts how often it is asked. */
class FakeFiles
{
  public readonly files = new Map<string, Buffer | number | string>();
  public readonly converted: Uint8Array[] = [];
  public readonly lastPages: number[] = [];
  public readonly convertedTypes: string[] = [];
  public conversion: PdfConversion | Error = { markdown: "", pageCount: 0, scannedPages: [] };
  /** What each sheet of a spreadsheet says, by its place. */
  public readonly sheets = new Map<number, string>();
  public readonly stopper = new AbortController();
  public readonly fetched: string[] = [];
  public readonly uploads = new Map<string, Buffer | number | string>();
  public readonly fetchedUploads: string[] = [];
  /** The type that the storage gives with every file that was sent. */
  public uploadType = "application/octet-stream";
  public lock: ConversionLock = freeLock;
  /** What converting a file does besides answering: a test makes it slow, to see how many run at once. */
  public onConvert: () => Promise<void> = () => Promise.resolve();

  public dependencies(configured = true): FileDependencies
  {
    return {
      fetchFile: (address) =>
      {
        this.fetched.push(address);
        const file = this.files.get(address);
        if (file === undefined)
        {
          return Promise.reject(new FetchRefusedError("HTTP_STATUS", "The site answered 404", 404));
        }
        if (typeof file === "number")
        {
          return Promise.reject(
            new FetchRefusedError("HTTP_STATUS", `The site answered ${String(file)}`, file),
          );
        }
        if (typeof file === "string") return Promise.reject(new FetchRefusedError("NETWORK", file));
        const result: PublicFetchResult = {
          status: "OK",
          finalUrl: address,
          contentType: "application/pdf",
          body: file,
          etag: null,
          lastModified: null,
        };
        return Promise.resolve(result);
      },
      fetchUpload: (link) =>
      {
        this.fetchedUploads.push(link);
        const file = this.uploads.get(link);
        if (file === undefined || typeof file === "number")
        {
          const status = file ?? 404;
          return Promise.reject(
            new FetchRefusedError("HTTP_STATUS", `The site answered ${String(status)}`, status),
          );
        }
        if (typeof file === "string") return Promise.reject(new FetchRefusedError("NETWORK", file));
        return Promise.resolve<PublicFetchResult>({
          status: "OK",
          finalUrl: link,
          contentType: this.uploadType,
          body: file,
          etag: null,
          lastModified: null,
        });
      },
      convert: configured
        ? async (pdf, _signal, lastPage, contentType, firstPage) =>
        {
          this.converted.push(pdf);
          this.convertedTypes.push(contentType);
          this.lastPages.push(lastPage);
          await this.onConvert();
          if (this.conversion instanceof Error) throw this.conversion;
          const sheet = firstPage === undefined ? undefined : this.sheets.get(firstPage);
          return sheet === undefined ? this.conversion : { markdown: sheet, pageCount: 0, scannedPages: [] };
        }
        : null,
      signal: this.stopper.signal,
      lock: this.lock,
    };
  }
}

const noFiles: FileDependencies = {
  fetchFile: () => Promise.reject(new FetchRefusedError("NETWORK", "No files in this test")),
  fetchUpload: () => Promise.reject(new FetchRefusedError("NETWORK", "No files in this test")),
  convert: null,
  signal: new AbortController().signal,
  lock: freeLock,
};

const manual = "https://exemplo.test/regulamento.pdf";

function pdfOf(text: string): Buffer
{
  return Buffer.from(`%PDF-1.7\n${text}`);
}

const manualMarkdown = [
  "## REGULAMENTO DO MUSEU",
  "## CAPÍTULO I",
  "- Art. 1º O museu abre de terça a domingo, das 10h às 18h.",
  "- § 1º Fecha nos feriados nacionais.",
  "- Art. 2º O ingresso custa vinte reais.",
  pageBreakMarker,
  "- Art. 3º A visita guiada dura uma hora.",
].join("\n\n");

interface OriginalRow
{
  readonly contentType: string;
  readonly size: number;
}

interface ScannedRow
{
  readonly scanned: boolean;
}

/** A file that cannot be read, why, and what makes the test world so. */
interface UnreadableFile
{
  readonly address: string;
  readonly reason: RegExp;
  readonly arrange: () => void;
}

interface CountRow
{
  readonly count: number;
}

interface DocumentRow
{
  readonly address: string;
  readonly removed: boolean;
}

interface SourceRow
{
  readonly needsBrowser: boolean;
  readonly uploadLink: string | null;
  readonly lastError: string | null;
  readonly lastCheckedAt: Date | null;
  readonly nextCheckAt: Date | null;
}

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

const created: KnowledgeScope[] = [];

/** A tenant of the test, erased when the test ends: a pass reads every site that is due, so one test's must not meet another's. */
function scopeOf(): KnowledgeScope
{
  const scope = { platformId, tenantId: `tenant-${randomUUID()}` };
  created.push(scope);
  return scope;
}

afterEach(async () =>
{
  for (const scope of created.splice(0)) await store.eraseTenant(scope);
});

async function siteOf(scope: KnowledgeScope, address = home, intervalSeconds = 3600): Promise<string>
{
  return store.addSource(scope, {
    kind: "SITE",
    address,
    language: "portuguese",
    checkIntervalSeconds: intervalSeconds,
  });
}

async function pass(
  web: FakeWeb,
  failures: unknown[] = [],
  settings = checkSettings(),
  files: FileDependencies = noFiles,
)
{
  return checkDueSources(
    store,
    settings,
    web.dependencies(),
    files,
    (_scope, _sourceId, error) => failures.push(error),
  );
}

async function documentsOf(sourceId: string): Promise<readonly DocumentRow[]>
{
  const rows = await owner.query<DocumentRow>(
    `SELECT address, removed_at IS NOT NULL AS removed FROM document WHERE source_id = $1`,
    [sourceId],
  );
  return rows.rows.toSorted((first, second) => (first.address < second.address ? -1 : 1));
}

async function sourceOf(sourceId: string): Promise<SourceRow>
{
  const rows = await owner.query<SourceRow>(
    `SELECT last_error AS "lastError", last_checked_at AS "lastCheckedAt", next_check_at AS "nextCheckAt", needs_browser AS "needsBrowser", upload_link AS "uploadLink" FROM source WHERE id = $1`,
    [sourceId],
  );
  const row = rows.rows[0];
  if (row === undefined) throw new Error("No such source");
  return row;
}

async function versionsOf(sourceId: string): Promise<number>
{
  const rows = await owner.query<CountRow>(
    `SELECT count(*)::int AS count FROM document_version v JOIN document d ON d.id = v.document_id WHERE d.source_id = $1`,
    [sourceId],
  );
  return rows.rows[0]?.count ?? 0;
}

function threePages(web: FakeWeb): void
{
  web.pages.set(
    home,
    page("Início", "Bem-vindo ao museu.", [
      "/horarios",
      "/ingressos",
      "https://outro.test/x",
    ]),
  );
  web.pages.set(
    "https://exemplo.test/horarios",
    page("Horários", "Abrimos de terça a domingo, das 10h às 18h.", ["/"]),
  );
  web.pages.set(
    "https://exemplo.test/ingressos",
    page("Ingressos", "O ingresso custa vinte reais.", ["/horarios"]),
  );
}

it("reads a site from its address, page by page with a pause, keeps the footer once, and answers from it", async () =>
{
  const scope = scopeOf();
  const sourceId = await siteOf(scope);
  const web = new FakeWeb();
  threePages(web);
  const start = web.time;
  const failures: unknown[] = [];
  const result = await pass(web, failures);
  expect(failures).toEqual([]);
  // A first read is the first-load lane's, before the loop over tenants that are due again.
  expect(result).toMatchObject({ scopes: 0, sources: 1, pages: 3, changed: 3, removed: 0, failed: 0 });
  expect(web.fetched).toEqual([home, "https://exemplo.test/horarios", "https://exemplo.test/ingressos"]);
  expect(web.pauses).toEqual([500, 500]);
  expect((await documentsOf(sourceId)).map((row) => row.address)).toEqual([
    "https://exemplo.test#footer",
    "https://exemplo.test/",
    "https://exemplo.test/horarios",
    "https://exemplo.test/ingressos",
  ]);
  const hits = await store.search(scope, "horário de funcionamento terça domingo", 5);
  expect(hits[0]?.address).toBe("https://exemplo.test/horarios");
  const source = await sourceOf(sourceId);
  expect(source.lastError).toBeNull();
  expect(source.lastCheckedAt).not.toBeNull();
  expect(source.nextCheckAt?.getTime() ?? 0).toBeGreaterThanOrEqual(start + 3600 * 1000);
  expect(await store.listProblems(scope)).toEqual([]);
});

it("takes nothing that is not due, and reads again only when the interval has passed, writing only what changed", async () =>
{
  const scope = scopeOf();
  const sourceId = await siteOf(scope);
  const web = new FakeWeb();
  threePages(web);
  await pass(web);
  const versions = await versionsOf(sourceId);
  expect(await pass(web)).toMatchObject({ sources: 0 });
  web.time += 3600 * 1000 + 1;
  expect(await pass(web)).toMatchObject({ sources: 1, pages: 3, changed: 0 });
  expect(await versionsOf(sourceId)).toBe(versions);
  web.pages.set(
    "https://exemplo.test/horarios",
    page("Horários", "Agora abrimos também às segundas.", ["/"]),
  );
  web.time += 3600 * 1000 + 1;
  expect(await pass(web)).toMatchObject({ sources: 1, changed: 1 });
  expect(await versionsOf(sourceId)).toBe(versions + 1);
  const hit = (await store.search(scope, "abrimos segundas", 5))[0];
  expect(hit).toMatchObject({ address: "https://exemplo.test/horarios", version: 2 });
});

it("stops answering with a page that is no longer linked, but only after a check that finished, and never with the footer", async () =>
{
  const scope = scopeOf();
  const sourceId = await siteOf(scope);
  const web = new FakeWeb();
  threePages(web);
  await pass(web);
  web.pages.set(home, page("Início", "Bem-vindo ao museu.", ["/horarios"]));
  // A check that stops at one page did not see the rest: nothing goes.
  web.time += 3600 * 1000 + 1;
  const cut = await pass(web, [], checkSettings({ maxPages: 1 }));
  expect(cut.removed).toBe(0);
  expect((await sourceOf(sourceId)).lastError).toBeNull();
  expect((await documentsOf(sourceId)).filter((row) => row.removed)).toEqual([]);
  web.time += 3600 * 1000 + 1;
  expect((await pass(web)).removed).toBe(1);
  expect((await documentsOf(sourceId)).filter((row) => row.removed).map((row) => row.address)).toEqual([
    "https://exemplo.test/ingressos",
  ]);
  expect(await store.search(scope, "ingresso custa vinte reais", 5)).toEqual([]);
  expect((await store.search(scope, "Rua das Flores", 5)).map((hit) => hit.address)).toEqual([
    "https://exemplo.test#footer",
  ]);
  // The page comes back: it answers again with the version it had.
  web.pages.set(home, page("Início", "Bem-vindo ao museu.", ["/horarios", "/ingressos"]));
  web.time += 3600 * 1000 + 1;
  await pass(web);
  expect((await store.search(scope, "ingresso custa vinte reais", 5))[0]).toMatchObject({ version: 1 });
});

it("stops where the time runs out, and says so, without removing anything", async () =>
{
  const scope = scopeOf();
  const sourceId = await siteOf(scope);
  const web = new FakeWeb();
  threePages(web);
  await pass(web);
  web.time += 3600 * 1000 + 1;
  // Each request takes eight minutes of the clock: the third would start after the fifteen are gone.
  for (const [address, fake] of [...web.pages]) web.pages.set(address, { ...fake, takesMs: 8 * 60 * 1000 });
  const result = await pass(web);
  expect(result.removed).toBe(0);
  // Not a failure: the round goes on at the next check, soon, from where it stopped.
  const source = await sourceOf(sourceId);
  expect(source.lastError).toBeNull();
  expect((source.nextCheckAt?.getTime() ?? 0) - web.time).toBeLessThanOrEqual(300 * 1000);
  expect((await store.listSources(scope))[0]?.round).toMatchObject({ read: 2 });
  expect((await documentsOf(sourceId)).filter((row) => row.removed)).toEqual([]);
});

it("keeps the version in force when a page fails, and says it as a problem until the page reads again", async () =>
{
  const scope = scopeOf();
  const sourceId = await siteOf(scope);
  const web = new FakeWeb();
  threePages(web);
  await pass(web);
  web.pages.set("https://exemplo.test/horarios", { fails: "connection reset" });
  web.time += 3600 * 1000 + 1;
  const failed = await pass(web);
  expect(failed.removed).toBe(0);
  expect(await store.listProblems(scope)).toMatchObject([{
    address: "https://exemplo.test/horarios",
    reason: "connection reset",
  }]);
  expect((await store.search(scope, "terça a domingo", 5))[0]).toMatchObject({ version: 1 });
  expect((await documentsOf(sourceId)).filter((row) => row.removed)).toEqual([]);
  web.time += 3600 * 1000 + 1;
  await pass(web);
  expect(await store.listProblems(scope)).toHaveLength(1);
  web.pages.set(
    "https://exemplo.test/horarios",
    page("Horários", "Abrimos de terça a domingo, das 10h às 18h.", ["/"]),
  );
  web.time += 3600 * 1000 + 1;
  await pass(web);
  expect(await store.listProblems(scope)).toEqual([]);
});

it("keeps what the site said while it is down, tries again within the hour, and clears the problem when it is back", async () =>
{
  const scope = scopeOf();
  const sourceId = await siteOf(scope, home, 86400);
  const web = new FakeWeb();
  threePages(web);
  await pass(web);
  web.pages.set(home, { fails: "getaddrinfo ENOTFOUND" });
  web.time += 86400 * 1000 + 1;
  const down = web.time;
  const result = await pass(web);
  expect(result).toMatchObject({ sources: 1, pages: 0, removed: 0 });
  const source = await sourceOf(sourceId);
  expect(source.lastError).toBe("getaddrinfo ENOTFOUND");
  expect(source.nextCheckAt?.getTime() ?? 0).toBeLessThanOrEqual(down + 3600 * 1000);
  expect(source.nextCheckAt?.getTime() ?? 0).toBeGreaterThan(down + 3500 * 1000);
  expect((await store.search(scope, "terça a domingo", 5))[0]).toMatchObject({ version: 1 });
  expect(await store.listProblems(scope)).toMatchObject([{ address: home }]);
  web.pages.set(home, page("Início", "Bem-vindo ao museu.", ["/horarios", "/ingressos"]));
  web.time += 3600 * 1000 + 1;
  expect(await pass(web)).toMatchObject({ sources: 1, pages: 3 });
  expect((await sourceOf(sourceId)).lastError).toBeNull();
  expect(await store.listProblems(scope)).toEqual([]);
});

it(
  "makes a problem of a page that says nothing, and of a page too deeply nested, and goes on with the others",
  async () =>
  {
    const scope = scopeOf();
    const sourceId = await siteOf(scope);
    const other = await siteOf(scope, "https://outro-exemplo.test/");
    const web = new FakeWeb();
    web.pages.set(home, page("Início", "Bem-vindo.", ["/vazia", "/fundo", "/boa"]));
    web.pages.set("https://exemplo.test/vazia", {
      html: "<html><body><nav>só menu</nav><script>1</script></body></html>",
    });
    web.pages.set("https://exemplo.test/fundo", {
      html: `<html><body>${"<div>".repeat(50_000)}Fundo${"</div>".repeat(50_000)}</body></html>`,
    });
    web.pages.set("https://exemplo.test/boa", page("Boa", "Uma página boa.", []));
    web.pages.set("https://outro-exemplo.test/", page("Outro", "Outro site, outro texto.", []));
    const failures: unknown[] = [];
    const result = await pass(web, failures);
    expect(failures).toEqual([]);
    expect(result.sources).toBe(2);
    const problems = await store.listProblems(scope);
    expect(problems.map((problem) => problem.address)).toContain("https://exemplo.test/vazia");
    expect(problems.find((problem) => problem.address === "https://exemplo.test/vazia")?.reason).toBe(
      "The page says nothing a reader can use",
    );
    expect((await store.search(scope, "página boa", 5))[0]?.address).toBe("https://exemplo.test/boa");
    expect((await store.search(scope, "Outro site", 5))[0]?.address).toBe("https://outro-exemplo.test/");
    expect(await sourceOf(other)).toMatchObject({ lastError: null });
    expect((await sourceOf(sourceId)).lastCheckedAt).not.toBeNull();
  },
  120000,
);

it("follows the site to where its start page ended, reads a page reached by two addresses once, and a text found under two paths once", async () =>
{
  const scope = scopeOf();
  const sourceId = await siteOf(scope, "https://exemplo.test/");
  const web = new FakeWeb();
  const www = "https://www.exemplo.test";
  web.pages.set("https://exemplo.test/", {
    ...page("Início", "Bem-vindo.", [
      "/sobre",
      "/sobre/",
      "/sobre/index.html",
      "/copia",
      "https://exemplo.test/fora",
    ]),
    finalUrl: `${www}/`,
  });
  web.pages.set(`${www}/sobre`, page("Sobre", "Somos um museu pequeno.", []));
  web.pages.set(`${www}/sobre/`, page("Sobre", "Somos um museu pequeno.", []));
  web.pages.set(`${www}/copia`, page("Sobre", "Somos um museu pequeno.", []));
  web.pages.set("https://exemplo.test/fora", page("Fora", "Outra origem.", []));
  await pass(web);
  expect(web.fetched).not.toContain("https://exemplo.test/fora");
  expect(web.fetched.filter((address) => address.includes("/sobre"))).toHaveLength(1);
  const documents = (await documentsOf(sourceId)).map((row) => row.address);
  expect(documents).toContain(`${www}/sobre`);
  expect(documents).not.toContain(`${www}/copia`);
  expect(documents).toContain(`${www}#footer`);
});

it("reads a page in the character set it is sent in, so that its accents are kept", async () =>
{
  const scope = scopeOf();
  await siteOf(scope);
  const web = new FakeWeb();
  web.pages.set(home, {
    contentType: "text/html; charset=iso-8859-1",
    body: Buffer.from(
      "<html><body><main><h1>Atenção</h1><p>Atendimento às crianças.</p></main></body></html>",
      "latin1",
    ),
  });
  await pass(web);
  expect((await store.search(scope, "atendimento crianças", 5))[0]?.text).toContain(
    "Atendimento às crianças",
  );
});

it("never takes a site that another pass holds, and not a site whose check is still running when the time runs out", async () =>
{
  const scope = scopeOf();
  const ids = [await siteOf(scope, "https://a.test/"), await siteOf(scope, "https://b.test/")];
  const at = new Date(Date.now() + 1000);
  const [first, second] = await Promise.all([
    store.claimDue(scope, at, 1, 1800),
    store.claimDue(scope, at, 1, 1800),
  ]);
  const taken = [...first, ...second].map((source) => source.id);
  expect(taken).toHaveLength(2);
  expect(new Set(taken)).toEqual(new Set(ids));
  expect(await store.claimDue(scope, at, 5, 1800)).toEqual([]);
  const settings = checkSettings();
  expect(settings.leaseSeconds).toBeGreaterThan(settings.limits.deadlineMs / 1000);
  const afterDeadline = new Date(at.getTime() + settings.limits.deadlineMs + 60_000);
  expect(await store.claimDue(scope, afterDeadline, 5, settings.leaseSeconds)).toEqual([]);
  const afterLease = new Date(at.getTime() + 1800 * 1000 + 1000);
  expect((await store.claimDue(scope, afterLease, 5, 1800)).map((source) => source.id).sort()).toEqual(
    [...ids].sort(),
  );
});

it("finds the tenants that have a site due, and only those", async () =>
{
  const due = scopeOf();
  const later = scopeOf();
  const removed = scopeOf();
  const note = scopeOf();
  await siteOf(due);
  await siteOf(later);
  const gone = await siteOf(removed);
  await store.removeSource(removed, gone);
  await store.addNote(note, { text: "Aberto aos sábados.", language: "portuguese" });
  await owner.query(`UPDATE source SET next_check_at = now() + interval '1 day' WHERE tenant_id = $1`, [
    later.tenantId,
  ]);
  const found = (await store.scopesDue(new Date(Date.now() + 1000))).map((scope) => scope.tenantId);
  expect(found).toContain(due.tenantId);
  for (const other of [later, removed, note]) expect(found).not.toContain(other.tenantId);
  await store.checkNow(later, (await store.listSources(later))[0]?.id ?? "");
  expect((await store.scopesDue(new Date(Date.now() + 1000))).map((scope) => scope.tenantId)).toContain(
    later.tenantId,
  );
});

it("keeps the sites of two tenants apart when one pass reads both", async () =>
{
  const first = scopeOf();
  const second = scopeOf();
  await siteOf(first);
  await siteOf(second);
  const web = new FakeWeb();
  threePages(web);
  await pass(web);
  for (const scope of [first, second])
  {
    expect(await store.search(scope, "ingresso vinte reais", 5)).toHaveLength(1);
  }
  expect((await store.listSources(first)).map((source) => source.id)).not.toEqual(
    (await store.listSources(second)).map((source) => source.id),
  );
});

it("stops answering with a page the site says is gone, though it is still linked, and keeps one that fails for a while", async () =>
{
  const scope = scopeOf();
  const sourceId = await siteOf(scope);
  const web = new FakeWeb();
  threePages(web);
  await pass(web);
  web.pages.set("https://exemplo.test/horarios", { status: 503 });
  web.pages.set("https://exemplo.test/ingressos", { status: 410 });
  web.time += 3600 * 1000 + 1;
  const result = await pass(web);
  expect(result.removed).toBe(1);
  expect((await documentsOf(sourceId)).filter((row) => row.removed).map((row) => row.address)).toEqual([
    "https://exemplo.test/ingressos",
  ]);
  expect((await store.search(scope, "terça a domingo", 5))[0]?.address).toBe("https://exemplo.test/horarios");
  expect(await store.search(scope, "ingresso custa vinte reais", 5)).toEqual([]);
  expect((await store.listProblems(scope)).map((problem) => problem.address).sort()).toEqual([
    "https://exemplo.test/horarios",
    "https://exemplo.test/ingressos",
  ]);
});

it("never lets a second pass take a site while the first is reading it, even the third site of a tenant", async () =>
{
  const scope = scopeOf();
  const hosts = ["https://a.test/", "https://b.test/", "https://c.test/"];
  for (const host of hosts) await siteOf(scope, host);
  const slow = (title: string): FakePage => ({
    ...page(title, `Texto de ${title}.`, []),
    takesMs: 15 * 60 * 1000,
  });
  const web = new FakeWeb();
  const meanwhile = new FakeWeb();
  for (const host of hosts) for (const clock of [web, meanwhile]) clock.pages.set(host, slow(host));
  let inner = false;
  let secondPass: Awaited<ReturnType<typeof pass>> | null = null;
  web.onFetch = async (address) =>
  {
    // The third site is the one whose lease would have run out: a second pass comes in as it starts.
    if (address !== hosts[2] || inner) return;
    inner = true;
    meanwhile.time = web.time + 1000;
    secondPass = await pass(meanwhile);
  };
  const first = await pass(web);
  expect(first.sources).toBe(3);
  expect(secondPass).toMatchObject({ sources: 0 });
  expect([...web.fetched, ...meanwhile.fetched].toSorted()).toEqual([...hosts].toSorted());
});

async function fileSourceOf(scope: KnowledgeScope, address = manual, intervalSeconds = 86400): Promise<string>
{
  return store.addSource(scope, {
    kind: "FILE",
    address,
    language: "portuguese",
    checkIntervalSeconds: intervalSeconds,
  });
}

it("reads a PDF with Docling, keeps its bytes, divides a law by article and paragraph, and answers from it", async () =>
{
  const scope = scopeOf();
  const sourceId = await fileSourceOf(scope);
  const web = new FakeWeb();
  const files = new FakeFiles();
  files.files.set(manual, pdfOf("regulamento"));
  files.conversion = { markdown: manualMarkdown, pageCount: 2, scannedPages: [] };
  const failures: unknown[] = [];
  const result = await pass(web, failures, checkSettings(), files.dependencies());
  expect(failures).toEqual([]);
  expect(result).toMatchObject({ scopes: 0, sources: 1, files: 1, changed: 1, failed: 0 });
  // One request for the whole file, asking for one page more than the most that is read.
  expect(files.lastPages).toEqual([201]);
  const hits = await store.search(scope, "quanto custa o ingresso", 5);
  expect(hits[0]).toMatchObject({ address: manual, scanned: false });
  expect(hits[0]?.text).toContain("Art. 2º O ingresso custa vinte reais");
  const paragraph = await store.search(scope, "feriados nacionais", 5);
  const read = paragraph[0] === undefined ? null : await store.read(scope, paragraph[0].key);
  expect(read?.parents.map((parent) => parent.heading)).toEqual(["Art. 1"]);
  expect(read?.page).toBe(1);
  expect((await store.search(scope, "visita guiada", 1))[0]?.page).toBe(2);
  const originals = await owner.query<OriginalRow>(
    `SELECT o.content_type AS "contentType", length(o.content)::int AS size FROM document_original o
     JOIN document_version v ON v.id = o.version_id JOIN document d ON d.id = v.document_id WHERE d.source_id = $1`,
    [sourceId],
  );
  expect(originals.rows).toEqual([{ contentType: "application/pdf", size: pdfOf("regulamento").length }]);
  expect((await sourceOf(sourceId)).lastError).toBeNull();
  expect(web.pauses).toEqual([10_000]);
  expect(await store.listProblems(scope)).toEqual([]);
});

it("does not convert a file again when its bytes are the same, and keeps a version only when the text changed", async () =>
{
  const scope = scopeOf();
  const sourceId = await fileSourceOf(scope, manual, 3600);
  const web = new FakeWeb();
  const files = new FakeFiles();
  files.files.set(manual, pdfOf("um"));
  files.conversion = { markdown: manualMarkdown, pageCount: 2, scannedPages: [] };
  await pass(web, [], checkSettings(), files.dependencies());
  web.time += 3600 * 1000 + 1;
  expect(await pass(web, [], checkSettings(), files.dependencies())).toMatchObject({ files: 1, changed: 0 });
  expect(files.converted).toHaveLength(1);
  // Other bytes that say the same: converted, and the text is the same, so there is no new version.
  files.files.set(manual, pdfOf("dois"));
  web.time += 3600 * 1000 + 1;
  expect(await pass(web, [], checkSettings(), files.dependencies())).toMatchObject({ changed: 0 });
  expect(files.converted).toHaveLength(2);
  expect(await versionsOf(sourceId)).toBe(1);
  // Other bytes that say something else: a new version, and the old one stays.
  files.files.set(manual, pdfOf("tres"));
  files.conversion = {
    markdown: manualMarkdown.replace("vinte reais", "trinta reais"),
    pageCount: 2,
    scannedPages: [],
  };
  web.time += 3600 * 1000 + 1;
  expect(await pass(web, [], checkSettings(), files.dependencies())).toMatchObject({ changed: 1 });
  expect(await versionsOf(sourceId)).toBe(2);
  const hits = await store.search(scope, "ingresso custa", 5);
  expect(hits[0]?.text).toContain("trinta reais");
  expect(hits[0]?.version).toBe(2);
});

it("marks as scanned the passages that come from a page read by OCR, and the version", async () =>
{
  const scope = scopeOf();
  // The second pass comes an hour later, so the source is due again then.
  const sourceId = await fileSourceOf(scope, manual, 3600);
  const files = new FakeFiles();
  files.files.set(manual, pdfOf("scan"));
  files.conversion = { markdown: manualMarkdown, pageCount: 2, scannedPages: [2] };
  const web = new FakeWeb();
  await pass(web, [], checkSettings(), files.dependencies());
  const first = await store.search(scope, "ingresso custa vinte reais", 5);
  expect(first[0]?.scanned).toBe(false);
  const third = await store.search(scope, "visita guiada dura uma hora", 5);
  expect(third[0]?.scanned).toBe(true);
  // One page is enough, and only of what the source says now.
  expect(await store.listSources(scope)).toMatchObject([{ id: sourceId, scanned: true }]);
  files.files.set(manual, pdfOf("text"));
  files.conversion = { markdown: `${manualMarkdown}\n\nAberto aos domingos`, pageCount: 2, scannedPages: [] };
  web.time += 3600 * 1000 + 1;
  expect(await pass(web, [], checkSettings(), files.dependencies())).toMatchObject({ changed: 1 });
  expect(await store.listSources(scope)).toMatchObject([{ id: sourceId, hasText: true, scanned: false }]);
  const rows = await owner.query<ScannedRow>(
    `SELECT v.scanned FROM document_version v JOIN document d ON d.id = v.document_id WHERE d.source_id = $1`,
    [sourceId],
  );
  expect(rows.rows.map(({ scanned }) => scanned).toSorted()).toEqual([false, true]);
});

it("says why a file was not read, and never makes a passage of it", async () =>
{
  const scope = scopeOf();
  const web = new FakeWeb();
  const files = new FakeFiles();
  const cases: readonly UnreadableFile[] = [
    {
      address: "https://exemplo.test/html.pdf",
      reason: /did not give a PDF/u,
      arrange: () => files.files.set("https://exemplo.test/html.pdf", Buffer.from("<html>Not found</html>")),
    },
    {
      address: "https://exemplo.test/long.pdf",
      reason: /more than 200 pages/u,
      arrange: () =>
      {
        files.files.set("https://exemplo.test/long.pdf", pdfOf("long"));
        files.conversion = {
          markdown: `${manualMarkdown}\n\n${pageBreakMarker}\n\n`,
          pageCount: 201,
          scannedPages: [],
        };
      },
    },
    {
      address: "https://exemplo.test/blank.pdf",
      reason: /says nothing a reader can use/u,
      arrange: () =>
      {
        files.files.set("https://exemplo.test/blank.pdf", pdfOf("blank"));
        files.conversion = { markdown: "<!-- image -->", pageCount: 1, scannedPages: [] };
      },
    },
    {
      address: "https://exemplo.test/down.pdf",
      reason: /could not be read: Docling request unavailable/u,
      arrange: () =>
      {
        files.files.set("https://exemplo.test/down.pdf", pdfOf("down"));
        files.conversion = new PdfConversionError("Docling request unavailable", { away: true });
      },
    },
    {
      address: "https://exemplo.test/slow.pdf",
      reason: /Docling conversion timed out/u,
      arrange: () =>
      {
        files.files.set("https://exemplo.test/slow.pdf", pdfOf("slow"));
        files.conversion = new PdfConversionError("Docling conversion timed out");
      },
    },
  ];
  for (const entry of cases)
  {
    const sourceId = await fileSourceOf(scope, entry.address, 86400);
    entry.arrange();
    web.time += 1;
    const result = await pass(web, [], checkSettings(), files.dependencies());
    expect(result).toMatchObject({ files: 1, changed: 0 });
    const problems = await store.listProblems(scope);
    expect(problems.find((problem) => problem.address === entry.address)?.reason).toMatch(entry.reason);
    expect(await versionsOf(sourceId)).toBe(0);
    expect((await sourceOf(sourceId)).lastError).toMatch(entry.reason);
  }
  // A converter that is down is tried again soon, and a file that is not a PDF at the normal interval.
  const down = (await store.listSources(scope)).find((source) => source.address.endsWith("down.pdf"));
  const html = (await store.listSources(scope)).find((source) => source.address.endsWith("html.pdf"));
  expect(Date.parse(down?.nextCheckAt ?? "") - web.time).toBeLessThanOrEqual(3600 * 1000);
  expect(Date.parse(html?.nextCheckAt ?? "") - web.time).toBeGreaterThan(80_000_000);
  // What fails because of the file, such as a conversion that times out, is not tried again within the hour.
  const slow = (await store.listSources(scope)).find((source) => source.address.endsWith("slow.pdf"));
  expect(Date.parse(slow?.nextCheckAt ?? "") - web.time).toBeGreaterThan(80_000_000);
});

it("tells the customer that PDFs are not set up when there is no Docling, and the file waits", async () =>
{
  const scope = scopeOf();
  const sourceId = await fileSourceOf(scope);
  const files = new FakeFiles();
  files.files.set(manual, pdfOf("x"));
  await pass(new FakeWeb(), [], checkSettings(), files.dependencies(false));
  expect((await store.listProblems(scope))[0]?.reason).toBe("PDF reading is not set up in this service");
  expect(await versionsOf(sourceId)).toBe(0);
  expect(files.converted).toEqual([]);
});

it("keeps answering with a file that cannot be reached for a while, and stops answering with one that is gone", async () =>
{
  const scope = scopeOf();
  const sourceId = await fileSourceOf(scope, manual, 3600);
  const web = new FakeWeb();
  const files = new FakeFiles();
  files.files.set(manual, pdfOf("um"));
  files.conversion = { markdown: manualMarkdown, pageCount: 2, scannedPages: [] };
  await pass(web, [], checkSettings(), files.dependencies());
  files.files.set(manual, 503);
  web.time += 3600 * 1000 + 1;
  await pass(web, [], checkSettings(), files.dependencies());
  expect((await store.search(scope, "ingresso custa", 5))[0]?.address).toBe(manual);
  files.files.delete(manual);
  web.time += 3600 * 1000 + 1;
  await pass(web, [], checkSettings(), files.dependencies());
  expect(await store.search(scope, "ingresso custa", 5)).toEqual([]);
  expect((await documentsOf(sourceId))[0]?.removed).toBe(true);
  // The same bytes are there again: it answers as before.
  files.files.set(manual, pdfOf("um"));
  web.time += 86_400_000;
  expect(await pass(web, [], checkSettings(), files.dependencies())).toMatchObject({ files: 1, failed: 0 });
  expect((await store.search(scope, "ingresso", 5))[0]).toMatchObject({ address: manual, version: 1 });
});

it("reads a new tenant's files in one pass, one conversion and a pause after each, and re-checks them one file per tenant per pass", async () =>
{
  const scope = scopeOf();
  const second = "https://exemplo.test/preco.pdf";
  await fileSourceOf(scope, manual, 60);
  await fileSourceOf(scope, second, 60);
  const web = new FakeWeb();
  const files = new FakeFiles();
  files.files.set(manual, pdfOf("um"));
  files.files.set(second, pdfOf("dois"));
  files.conversion = { markdown: manualMarkdown, pageCount: 2, scannedPages: [] };
  expect(await pass(web, [], checkSettings(), files.dependencies())).toMatchObject({ files: 2 });
  expect(files.converted).toHaveLength(2);
  expect(web.pauses).toEqual([10_000, 10_000]);
  // Read once, they are re-checks: one file per tenant in a pass, and the same bytes are not converted again.
  const later = new FakeWeb();
  later.time = web.time + 120_000;
  expect(await pass(later, [], checkSettings(), files.dependencies())).toMatchObject({ files: 1 });
  expect(await pass(later, [], checkSettings(), files.dependencies())).toMatchObject({ files: 1 });
  expect(await pass(later, [], checkSettings(), files.dependencies())).toMatchObject({ files: 0 });
  expect(files.converted).toHaveLength(2);
});

it("reads the sources never read ahead of every re-check, interleaving tenants, and a first read that fails joins the normal lane", async () =>
{
  const busy = scopeOf();
  const newcomer = scopeOf();
  const second = scopeOf();
  // The first tenant's site was read already, and is due again: a re-check.
  await siteOf(busy);
  const first = new FakeWeb();
  threePages(first);
  await pass(first);
  const later = new FakeWeb();
  later.time = first.time + 7200 * 1000;
  threePages(later);
  // Two new tenants: three files and two files, one site each in the first, none in the second.
  const names = (tag: string, count: number): string[] =>
    Array.from({ length: count }, (_, index) => `https://exemplo.test/${tag}-${String(index)}.pdf`);
  const filesOfNewcomer = names("a", 3);
  const filesOfSecond = names("b", 2);
  for (const name of filesOfNewcomer) await fileSourceOf(newcomer, name);
  for (const name of filesOfSecond) await fileSourceOf(second, name);
  const files = new FakeFiles();
  for (const name of [...filesOfNewcomer, ...filesOfSecond]) files.files.set(name, pdfOf(name));
  files.conversion = { markdown: manualMarkdown, pageCount: 2, scannedPages: [] };
  const result = await pass(later, [], checkSettings(), files.dependencies());
  // Each tenant's first, then each tenant's second...: a customer with three files does not hold back the next one.
  expect(files.fetched.slice(0, 5)).toEqual([
    filesOfNewcomer[0],
    filesOfSecond[0],
    filesOfNewcomer[1],
    filesOfSecond[1],
    filesOfNewcomer[2],
  ]);
  expect(result).toMatchObject({ files: 5, failed: 0 });
  // The re-check of the busy tenant's site came after all of them.
  expect(later.fetched[0]).toBe(home);
  expect(files.converted).toHaveLength(5);
  // A first read that fails is a read: the source leaves the first-load lane and goes by its own interval.
  const broken = scopeOf();
  await fileSourceOf(broken, "https://exemplo.test/missing.pdf");
  const outOfLane = new FakeWeb();
  outOfLane.time = later.time;
  await pass(outOfLane, [], checkSettings(), new FakeFiles().dependencies());
  expect(await store.firstLoadDue(new Date(outOfLane.time + 1000), 100)).toEqual([]);
});

it("never converts two files at once across processes, and a file waits for the next pass when Docling is busy", async () =>
{
  const lockPool = new pg.Pool({ connectionString: environment.connectionUrl("knowledge"), max: 6 });
  try
  {
    const tenants = [scopeOf(), scopeOf()];
    const addresses: string[] = [];
    for (const [index, scope] of tenants.entries())
    {
      for (let count = 0; count < 2; count += 1)
      {
        const address = `https://exemplo.test/lock-${String(index)}-${String(count)}.pdf`;
        addresses.push(address);
        await fileSourceOf(scope, address);
      }
    }
    let running = 0;
    let most = 0;
    const slow = (): FakeFiles =>
    {
      const files = new FakeFiles();
      for (const address of addresses) files.files.set(address, pdfOf(address));
      files.conversion = { markdown: manualMarkdown, pageCount: 2, scannedPages: [] };
      files.lock = new PostgreSqlConversionLock(lockPool);
      files.onConvert = async () =>
      {
        running += 1;
        most = Math.max(most, running);
        await new Promise<void>((resolve) => setTimeout(resolve, 150));
        running -= 1;
      };
      return files;
    };
    const first = slow();
    const other = slow();
    const [one, two] = await Promise.all([
      pass(new FakeWeb(), [], checkSettings(), first.dependencies()),
      pass(new FakeWeb(), [], checkSettings(), other.dependencies()),
    ]);
    expect(most).toBe(1);
    expect(one.files + two.files).toBeGreaterThanOrEqual(1);
    // What was left goes in the next passes, one conversion at a time.
    for (let round = 0; round < 6; round += 1)
    {
      await pass(new FakeWeb(), [], checkSettings(), first.dependencies());
    }
    expect(most).toBe(1);
    expect(first.converted.length + other.converted.length).toBe(4);
  }
  finally
  {
    await lockPool.end();
  }
});

it("gives back a killed pass's claim when its lease ends, and its Docling lock when its connection closes", async () =>
{
  const scope = scopeOf();
  const sourceId = await siteOf(scope, "https://exemplo.test/killed");
  const now = new Date(Date.now() + 1000);
  const claimed = await store.claimFirstLoad(scope, sourceId, now, 1800);
  expect(claimed?.id).toBe(sourceId);
  // The pass died: nobody else takes it while the lease runs, and it is the same source once the lease has ended.
  expect(await store.claimFirstLoad(scope, sourceId, new Date(now.getTime() + 60_000), 1800)).toBeNull();
  const afterLease = new Date(now.getTime() + 1801 * 1000);
  expect((await store.firstLoadDue(afterLease, 1000)).map((item) => item.sourceId)).toContain(sourceId);
  expect((await store.claimFirstLoad(scope, sourceId, afterLease, 1800))?.id).toBe(sourceId);
  // A pod that dies closes its connection, and the lock goes with it.
  const lockPool = new pg.Pool({ connectionString: environment.connectionUrl("knowledge"), max: 3 });
  try
  {
    const lock = new PostgreSqlConversionLock(lockPool);
    const held = await lockPool.connect();
    await held.query("SELECT pg_advisory_lock($1::bigint)", [conversionLockKey]);
    expect(await lock.tryAcquire()).toBeNull();
    held.release(true);
    let lease = await lock.tryAcquire();
    for (let attempt = 0; lease === null && attempt < 20; attempt += 1)
    {
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      lease = await lock.tryAcquire();
    }
    expect(lease).not.toBeNull();
    await lease?.release();
  }
  finally
  {
    await lockPool.end();
  }
});

const jpegOf = (tag: string): Buffer =>
  Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(tag)]);
const uploadLink = "https://files.example.test/knowledge-uploads/abc?signature=synthetic";
const otherLink = "https://files.example.test/knowledge-uploads/def?signature=synthetic";

it("reads a file the person sent once from its link, clears the link, and never checks it again", async () =>
{
  const scope = scopeOf();
  const { sourceId } = await store.addUpload(scope, {
    name: "tabela.pdf",
    link: uploadLink,
    language: "portuguese",
  });
  const files = new FakeFiles();
  files.uploads.set(uploadLink, pdfOf("tabela"));
  files.conversion = { markdown: manualMarkdown, pageCount: 2, scannedPages: [] };
  const web = new FakeWeb();
  expect(await pass(web, [], checkSettings(), files.dependencies())).toMatchObject({
    files: 1,
    changed: 1,
    failed: 0,
  });
  expect(files.fetchedUploads).toEqual([uploadLink]);
  expect(files.fetched).toEqual([]);
  const source = await sourceOf(sourceId);
  expect(source).toMatchObject({ uploadLink: null, nextCheckAt: null, lastError: null });
  expect(source.lastCheckedAt).not.toBeNull();
  const hits = await store.search(scope, "quanto custa o ingresso", 5);
  expect(hits[0]).toMatchObject({ address: "tabela.pdf", scanned: false });
  // A later pass, even a long time later, does not download it again, and a check-now does not wake it.
  const later = new FakeWeb();
  later.time = web.time + 90 * 86_400_000;
  await pass(later, [], checkSettings(), files.dependencies());
  expect(await store.checkNow(scope, sourceId)).toBe(false);
  await pass(later, [], checkSettings(), files.dependencies());
  expect(files.fetchedUploads).toEqual([uploadLink]);
  expect((await store.listSources(scope))[0]).toMatchObject({
    address: "tabela.pdf",
    kind: "FILE",
    nextCheckAt: null,
  });
});

it("reads a photo with OCR and marks it scanned, to be confirmed", async () =>
{
  const scope = scopeOf();
  await store.addUpload(scope, { name: "cardapio.jpg", link: uploadLink, language: "portuguese" });
  const files = new FakeFiles();
  files.uploads.set(uploadLink, jpegOf("photo"));
  files.conversion = {
    markdown: "## CARDAPIO\n\nPrato do dia custa trinta reais",
    pageCount: 1,
    scannedPages: [],
  };
  expect(await pass(new FakeWeb(), [], checkSettings(), files.dependencies())).toMatchObject({
    files: 1,
    failed: 0,
  });
  expect(files.convertedTypes).toEqual(["image/jpeg"]);
  const hits = await store.search(scope, "prato do dia", 5);
  expect(hits[0]).toMatchObject({ address: "cardapio.jpg", scanned: true, page: null });
});

it("reads a Word file from its address by its headings, with no page and nothing to confirm, and keeps the file", async () =>
{
  const scope = scopeOf();
  const address = "https://exemplo.test/ficha.docx";
  const sourceId = await fileSourceOf(scope, address, 3600);
  const files = new FakeFiles();
  const file = wordOf("ficha");
  files.files.set(address, file);
  files.conversion = {
    markdown: "# Ficha de matrícula\n\n## Documentos\n\n- Comprovante de residência",
    pageCount: 0,
    scannedPages: [],
  };
  const result = await pass(new FakeWeb(), [], checkSettings(), files.dependencies());
  expect(result).toMatchObject({ files: 1, changed: 1, failed: 0 });
  expect(files.convertedTypes).toEqual([wordContentType]);
  const [hit] = await store.search(scope, "comprovante de residência", 5);
  expect(hit).toMatchObject({ heading: "Documentos", page: null, scanned: false });
  expect(await store.listSources(scope)).toMatchObject([{ id: sourceId, contentType: wordContentType }]);
  const original = await store.readOriginal(scope, hit?.key ?? "");
  expect(original?.contentType).toBe(wordContentType);
  expect(file.equals(original?.content ?? new Uint8Array())).toBe(true);
});

it("reads a spreadsheet sheet by sheet, never a hidden one, and says the sheet of what it finds", async () =>
{
  const scope = scopeOf();
  const address = "https://exemplo.test/precos.xlsx";
  await fileSourceOf(scope, address, 3600);
  const files = new FakeFiles();
  files.files.set(
    address,
    spreadsheetOf(
      "<sheet name=\"Centro\"/>",
      "<sheet name=\"Custos\" state=\"hidden\"/>",
      "<sheet name=\"Norte\"/>",
    ),
  );
  files.sheets.set(1, "| Serviço | Preço |\n| - | - |\n| Corte | 50 |");
  files.sheets.set(2, "| Serviço | Custo |\n| - | - |\n| Corte | 12 |");
  files.sheets.set(3, "| Serviço | Preço |\n| - | - |\n| Corte | 60 |");
  await pass(new FakeWeb(), [], checkSettings(), files.dependencies());
  expect(files.lastPages).toEqual([1, 3]);
  const hits = await store.search(scope, "corte", 5);
  expect(hits.map(({ page, text }) => ({ page, text })).sort((a, b) => a.text.localeCompare(b.text))).toEqual(
    [
      { page: null, text: "Centro\nServiço | Preço\nCorte | 50" },
      { page: null, text: "Norte\nServiço | Preço\nCorte | 60" },
    ],
  );
});

it("does not convert a spreadsheet of more sheets than are read, and says so", async () =>
{
  const address = "https://exemplo.test/muitas.xlsx";
  const sourceId = await fileSourceOf(scopeOf(), address, 3600);
  const files = new FakeFiles();
  files.files.set(
    address,
    spreadsheetOf(...Array.from({ length: 201 }, (_, index) => `<sheet name="Folha ${String(index)}"/>`)),
  );
  await pass(new FakeWeb(), [], checkSettings(), files.dependencies());
  expect(files.converted).toEqual([]);
  expect((await sourceOf(sourceId)).lastError).toBe(tooManySheetsReason(200));
});

it("does not convert a small file that has too much in it, and says so", async () =>
{
  const address = "https://exemplo.test/bomba.docx";
  const sourceId = await fileSourceOf(scopeOf(), address, 3600);
  const files = new FakeFiles();
  files.files.set(address, zipOf({ "word/document.xml": "" }, 0xffffffff));
  await pass(new FakeWeb(), [], checkSettings(), files.dependencies());
  expect(files.converted).toEqual([]);
  expect((await sourceOf(sourceId)).lastError).toBe(problemReasons.fileExpandsTooMuch);
});

it("keeps what was said in an audio without Docling, marked to be confirmed, and says that it came from one", async () =>
{
  const scope = scopeOf();
  const { sourceId } = await store.addUpload(scope, {
    name: "Áudio do dono",
    link: uploadLink,
    language: "portuguese",
  });
  const files = new FakeFiles();
  files.uploadType = "text/plain; charset=utf-8";
  files.uploads.set(uploadLink, Buffer.from("A pensão abre às nove. O almoço custa trinta reais."));
  expect(await pass(new FakeWeb(), [], checkSettings(), files.dependencies())).toMatchObject({
    files: 1,
    changed: 1,
    failed: 0,
  });
  expect(files.converted).toHaveLength(0);
  expect(await store.search(scope, "quanto custa o almoço", 5)).toMatchObject([{
    address: "Áudio do dono",
    text: "A pensão abre às nove. O almoço custa trinta reais.",
    scanned: true,
  }]);
  expect(await sourceOf(sourceId)).toMatchObject({ uploadLink: null, nextCheckAt: null, lastError: null });
  expect(await store.listSources(scope)).toMatchObject([{
    id: sourceId,
    contentType: "text/plain",
    scanned: true,
  }]);
  // A photo takes its place: the audio goes on answering until the photo is read.
  files.uploadType = "application/octet-stream";
  files.uploads.set(otherLink, jpegOf("photo"));
  files.conversion = {
    markdown: "## CARDAPIO\n\nO almoço custa quarenta reais",
    pageCount: 1,
    scannedPages: [],
  };
  await store.addUpload(scope, {
    name: "Cardápio",
    link: otherLink,
    language: "portuguese",
    replacesSourceId: sourceId,
  });
  expect(await store.listSources(scope)).toMatchObject([{ contentType: "text/plain" }]);
  await pass(new FakeWeb(), [], checkSettings(), files.dependencies());
  expect(await store.listSources(scope)).toMatchObject([{ contentType: "image/jpeg" }]);
});

it("says that an audio with no words says nothing, and takes no other type for one", async () =>
{
  const scope = scopeOf();
  const { sourceId } = await store.addUpload(scope, {
    name: "Silêncio",
    link: uploadLink,
    language: "portuguese",
  });
  const files = new FakeFiles();
  files.uploadType = "text/plain";
  files.uploads.set(uploadLink, Buffer.from(" \n"));
  await pass(new FakeWeb(), [], checkSettings(), files.dependencies());
  expect(await sourceOf(sourceId)).toMatchObject({
    lastError: "The file says nothing a reader can use",
    uploadLink: null,
    nextCheckAt: null,
  });
  files.uploadType = "text/html";
  const { sourceId: page } = await store.addUpload(scope, {
    name: "Página",
    link: otherLink,
    language: "portuguese",
  });
  files.uploads.set(otherLink, Buffer.from("Não é um áudio."));
  await pass(new FakeWeb(), [], checkSettings(), files.dependencies());
  expect(await sourceOf(page)).toMatchObject({ lastError: problemReasons.fileNotAccepted });
});

it("ends an expired link with the error and no retry, and keeps a link that failed for a moment to try again", async () =>
{
  const scope = scopeOf();
  const { sourceId: expired } = await store.addUpload(scope, {
    name: "velho.pdf",
    link: uploadLink,
    language: "portuguese",
  });
  const files = new FakeFiles();
  files.uploads.set(uploadLink, 403);
  const web = new FakeWeb();
  await pass(web, [], checkSettings(), files.dependencies());
  expect(await sourceOf(expired)).toMatchObject({
    lastError: "O arquivo expirou. Envie de novo.",
    uploadLink: null,
    nextCheckAt: null,
  });
  const later = new FakeWeb();
  later.time = web.time + 7 * 86_400_000;
  await pass(later, [], checkSettings(), files.dependencies());
  expect(files.fetchedUploads).toEqual([uploadLink]);
  expect(await store.listProblems(scope)).toMatchObject([{ address: "velho.pdf" }]);
  // A link the storage could not be reached by is kept, and tried again.
  const other = "https://files.example.test/knowledge-uploads/def?signature=synthetic";
  const { sourceId: moment } = await store.addUpload(scope, {
    name: "novo.pdf",
    link: other,
    language: "portuguese",
  });
  files.uploads.set(other, "connection reset");
  const retry = new FakeWeb();
  retry.time = later.time;
  await pass(retry, [], checkSettings(), files.dependencies());
  expect(await sourceOf(moment)).toMatchObject({ uploadLink: other });
  expect((await sourceOf(moment)).nextCheckAt).not.toBeNull();
  files.uploads.set(other, pdfOf("novo"));
  files.conversion = { markdown: manualMarkdown, pageCount: 2, scannedPages: [] };
  const again = new FakeWeb();
  again.time = later.time + 2 * 3600_000;
  expect(await pass(again, [], checkSettings(), files.dependencies())).toMatchObject({
    files: 1,
    changed: 1,
  });
  expect(await sourceOf(moment)).toMatchObject({ uploadLink: null, nextCheckAt: null, lastError: null });
});

it("refuses what the person sent that is not a PDF or a photo, and sends the name, not the link, as the address", async () =>
{
  const scope = scopeOf();
  const { sourceId } = await store.addUpload(scope, {
    name: "x.pdf",
    link: uploadLink,
    language: "portuguese",
  });
  const files = new FakeFiles();
  files.uploads.set(uploadLink, Buffer.from("<html>not a file</html>"));
  await pass(new FakeWeb(), [], checkSettings(), files.dependencies());
  expect(await sourceOf(sourceId)).toMatchObject({
    lastError: problemReasons.fileNotAccepted,
    uploadLink: null,
    nextCheckAt: null,
  });
  expect(files.converted).toHaveLength(0);
});

it("gives back a site that is there already, and one that was removed answers again only once it is read again", async () =>
{
  const scope = scopeOf();
  const sourceId = await siteOf(scope);
  const web = new FakeWeb();
  web.pages.set(home, page("Início", "Bem-vindo ao museu dos trens.", []));
  await pass(web);
  expect(await siteOf(scope)).toBe(sourceId);
  expect((await store.search(scope, "museu dos trens", 5))[0]).toMatchObject({ version: 1 });
  expect(await store.removeSource(scope, sourceId)).toBe(true);

  expect(await siteOf(scope)).toBe(sourceId);
  expect(await store.listSources(scope)).toMatchObject([{
    removed: false,
    lastCheckedAt: null,
    lastError: null,
  }]);
  expect(await store.search(scope, "museu dos trens", 5)).toEqual([]);
  expect((await store.listDocuments(scope, sourceId, null)).documents).toEqual([]);
  // It cannot be read: what it said before it was removed stays unsaid.
  web.time += 1000;
  web.pages.set(home, { fails: "getaddrinfo ENOTFOUND" });
  await pass(web);
  expect(await store.search(scope, "museu dos trens", 5)).toEqual([]);
  // The same words as before are a reading of their own.
  web.pages.set(home, page("Início", "Bem-vindo ao museu dos trens.", []));
  web.time += 86_400_000;
  await pass(web);
  expect((await store.search(scope, "museu dos trens", 5))[0]).toMatchObject({ version: 2 });
});

const priceList = (price: string): PdfConversion => ({
  markdown: `## TABELA\n\nO ingresso do museu custa ${price} reais`,
  pageCount: 1,
  scannedPages: [],
});

it("puts a file in the place of another, which answers until the new one is read and goes on when it cannot be", async () =>
{
  const scope = scopeOf();
  const upload = { name: "tabela.pdf", link: uploadLink, language: "portuguese" } as const;
  const { sourceId } = await store.addUpload(scope, upload);
  expect((await store.listSources(scope))[0]).toMatchObject({ waits: true, hasText: false });
  const files = new FakeFiles();
  const web = new FakeWeb();
  files.uploads.set(uploadLink, pdfOf("vinte"));
  files.conversion = priceList("vinte");
  await pass(web, [], checkSettings(), files.dependencies());
  const said = async (): Promise<string | undefined> =>
    (await store.search(scope, "quanto custa o ingresso", 5))[0]?.text;

  // The name alone replaces nothing.
  expect(await store.addUpload(scope, { ...upload, link: otherLink })).toEqual({ sourceId, added: false });
  expect((await sourceOf(sourceId)).uploadLink).toBeNull();

  const replacement = { ...upload, link: otherLink, replacesSourceId: sourceId };
  expect((await store.listSources(scope))[0]).toMatchObject({ waits: false, hasText: true, text: null });
  expect(await store.addUpload(scope, replacement)).toEqual({ sourceId, added: true });
  expect((await store.listSources(scope))[0]).toMatchObject({ waits: true, hasText: true });
  expect(await said()).toContain("vinte");
  files.uploads.set(otherLink, Buffer.from("<html>not a file</html>"));
  web.time += 60_000;
  await pass(web, [], checkSettings(), files.dependencies());
  expect((await sourceOf(sourceId)).lastError).toBe(problemReasons.fileNotAccepted);
  expect(await said()).toContain("vinte");

  expect(await store.addUpload(scope, replacement)).toEqual({ sourceId, added: true });
  files.uploads.set(otherLink, pdfOf("trinta"));
  files.conversion = priceList("trinta");
  web.time += 60_000;
  await pass(web, [], checkSettings(), files.dependencies());
  expect(await said()).toContain("trinta");
  expect(await sourceOf(sourceId)).toMatchObject({ lastError: null, uploadLink: null, nextCheckAt: null });
  expect(await store.listProblems(scope)).toEqual([]);
  expect(await store.listSources(scope)).toHaveLength(1);
});

it("replaces only a file that was sent and is there", async () =>
{
  const scope = scopeOf();
  const upload = { name: "tabela.pdf", link: uploadLink, language: "portuguese" } as const;
  const { sourceId: removed } = await store.addUpload(scope, upload);
  await store.removeSource(scope, removed);
  const ofTheWeb = await store.addSource(scope, {
    kind: "FILE",
    address: "https://exemplo.test/regulamento.pdf",
    language: "portuguese",
  });
  for (const replacesSourceId of [removed, ofTheWeb, await siteOf(scope), randomUUID()])
  {
    expect(await store.addUpload(scope, { ...upload, replacesSourceId })).toMatchObject({ added: false });
  }
});

it("keeps nothing of a file that was replaced, or removed and sent again, while it was being read", async () =>
{
  const scope = scopeOf();
  const upload = { name: "tabela.pdf", link: uploadLink, language: "portuguese" } as const;
  const { sourceId } = await store.addUpload(scope, upload);
  const files = new FakeFiles();
  files.uploads.set(uploadLink, pdfOf("vinte"));
  files.uploads.set(otherLink, pdfOf("trinta"));
  files.conversion = priceList("vinte");
  const swaps = [
    () => store.addUpload(scope, { ...upload, link: otherLink, replacesSourceId: sourceId }),
    async () =>
    {
      await store.removeSource(scope, sourceId);
      return store.addUpload(scope, { ...upload, link: otherLink });
    },
  ];
  for (const swap of swaps)
  {
    const settings = checkSettings();
    const [claimed] = await store.claimDue(
      scope,
      new Date(Date.now() + 60_000),
      1,
      settings.leaseSeconds,
      "FILE",
    );
    if (claimed === undefined) throw new Error("Nothing was taken");
    files.onConvert = async () => expect(await swap()).toEqual({ sourceId, added: true });
    expect(await readFileSource(store, scope, claimed, settings.fileLimits, files.dependencies()))
      .toMatchObject({
        changed: 0,
      });
    await store.finishCheck(scope, sourceId, {
      heldUntil: claimed.heldUntil,
      at: new Date(),
      error: null,
      dueInSeconds: null,
      clearUploadLink: true,
    });
    expect(await store.search(scope, "quanto custa o ingresso", 5)).toEqual([]);
    const waiting = await sourceOf(sourceId);
    expect(waiting.uploadLink).toBe(otherLink);
    expect(waiting.nextCheckAt).not.toBeNull();
  }
});

/** What a page draws by script: a heading and enough text that it is not almost empty. */
function drawnPage(title: string, links: readonly string[]): string
{
  const menu = links.map((link) => `<a href="${link}">${link}</a>`).join(" ");
  const text =
    "A prefeitura atende o publico de segunda a sexta, das oito as dezessete horas, na sede da cidade. "
      .repeat(3);
  return `<html><head><title>${title}</title></head><body><nav>${menu}</nav><main><h1>${title}</h1><p>${text}</p></main></body></html>`;
}

const emptyShell = (links: readonly string[]): FakePage => ({
  html: `<html><head><title>Loading</title></head><body><nav>${
    links.map((link) => `<a href="${link}">${link}</a>`).join(" ")
  }</nav><div id="app"></div></body></html>`,
});

it("draws with the Web Browser a page that comes almost empty, marks the site, and reads its next pages straight from the browser", async () =>
{
  const scope = scopeOf();
  const sourceId = await siteOf(scope);
  const web = new FakeWeb();
  web.browser = true;
  web.pages.set(home, emptyShell(["/horarios"]));
  web.drawn.set(home, drawnPage("Inicio", ["/horarios"]));
  web.drawn.set("https://exemplo.test/horarios", drawnPage("Horarios", ["/"]));
  const failures: unknown[] = [];
  const result = await pass(web, failures);
  expect(failures).toEqual([]);
  expect(result).toMatchObject({ sources: 1, pages: 2, failed: 0 });
  // The start page was read the simple way first; once the browser gave more, the site is marked and goes straight to it.
  expect(web.fetched).toEqual([home]);
  expect(web.rendered).toEqual([home, "https://exemplo.test/horarios"]);
  expect((await sourceOf(sourceId)).needsBrowser).toBe(true);
  expect((await documentsOf(sourceId)).map((row) => row.address)).toContain("https://exemplo.test/horarios");
  // The next check of a marked site does not read the simple way at all.
  const again = new FakeWeb();
  again.browser = true;
  again.drawn.set(home, drawnPage("Inicio", ["/horarios"]));
  again.drawn.set("https://exemplo.test/horarios", drawnPage("Horarios", ["/"]));
  again.time = web.time + 7200 * 1000;
  await pass(again, failures);
  expect(again.fetched).toEqual([]);
  expect(again.rendered).toEqual([home, "https://exemplo.test/horarios"]);
});

it("does not mark a site whose page is empty for the browser too, or whose browser could not be reached, and reads without a browser as before", async () =>
{
  const scope = scopeOf();
  const sourceId = await siteOf(scope);
  const web = new FakeWeb();
  web.browser = true;
  web.pages.set(home, emptyShell([]));
  web.drawn.set(home, emptyShell([]).html ?? "");
  await pass(web);
  expect((await sourceOf(sourceId)).needsBrowser).toBe(false);
  expect(await store.listProblems(scope)).toHaveLength(1);
  // The browser is down: the page stays a problem, the site is not marked, and nothing throws.
  const down = new FakeWeb();
  down.browser = true;
  down.pages.set(home, emptyShell([]));
  down.time = web.time + 7200 * 1000;
  const failures: unknown[] = [];
  await pass(down, failures);
  expect(failures).toEqual([]);
  expect(down.rendered).toEqual([home]);
  expect((await sourceOf(sourceId)).needsBrowser).toBe(false);
});

it("keeps the versions and records no problem when the browser is full or away on a site that is marked, and reads it again at the next check", async () =>
{
  const scope = scopeOf();
  const sourceId = await siteOf(scope);
  const web = new FakeWeb();
  web.browser = true;
  web.pages.set(home, emptyShell(["/horarios"]));
  web.drawn.set(home, drawnPage("Inicio", ["/horarios"]));
  web.drawn.set("https://exemplo.test/horarios", drawnPage("Horarios", ["/"]));
  await pass(web);
  const before = await documentsOf(sourceId);
  expect(before.length).toBeGreaterThan(1);
  expect((await sourceOf(sourceId)).needsBrowser).toBe(true);
  const busy = new FakeWeb();
  busy.browser = true;
  busy.browserBusy = true;
  busy.time = web.time + 7200 * 1000;
  const failures: unknown[] = [];
  await pass(busy, failures);
  expect(failures).toEqual([]);
  expect(busy.fetched).toEqual([]);
  expect(await store.listProblems(scope)).toEqual([]);
  expect(await documentsOf(sourceId)).toEqual(before);
  expect((await sourceOf(sourceId)).lastError).not.toBeNull();
  const back = new FakeWeb();
  back.browser = true;
  back.drawn.set(home, drawnPage("Inicio", ["/horarios"]));
  back.drawn.set("https://exemplo.test/horarios", drawnPage("Horarios", ["/"]));
  back.time = busy.time + 7200 * 1000;
  await pass(back);
  expect(back.rendered).toEqual([home, "https://exemplo.test/horarios"]);
  expect((await sourceOf(sourceId)).lastError).toBeNull();
});

it("uses the drawn text of a page that is short by itself, but marks the site only when the browser takes it past the threshold", async () =>
{
  const scope = scopeOf();
  const sourceId = await siteOf(scope);
  const web = new FakeWeb();
  web.browser = true;
  web.pages.set(home, page("Contato", "Fale conosco.", []));
  web.drawn.set(
    home,
    "<html><head><title>Contato</title></head><body><main><h1>Contato</h1><p>Fale conosco. Aceitamos cookies neste site.</p></main></body></html>",
  );
  await pass(web);
  expect(web.rendered).toEqual([home]);
  expect((await sourceOf(sourceId)).needsBrowser).toBe(false);
  const hits = await store.search(scope, "aceitamos cookies", 3);
  expect(hits[0]?.address).toBe(home);
});

it.each(["saved", "failed"])(
  "keeps nothing of a check that the platform's site overtook, when its next page is %s",
  async (what) =>
  {
    const scope = scopeOf();
    const siteId = await siteOf(scope);
    const web = new FakeWeb();
    web.pages.set(home, page("Início", "Bem-vindo ao museu dos trens.", ["/bilhetes"]));
    web.pages.set(`${home}bilhetes`, page("Bilhetes", "O bilhete custa dez reais.", []));
    await pass(web);
    // The next check finds other words, or no page, and the site changes hands before it can say so.
    if (what === "saved")
    {
      web.pages.set(`${home}bilhetes`, page("Bilhetes", "O bilhete custa vinte reais.", []));
    }
    if (what === "failed") web.pages.set(`${home}bilhetes`, { fails: "getaddrinfo ENOTFOUND" });
    const lastPage = `${home}bilhetes`;
    web.onFetch = async (address) =>
    {
      if (address !== lastPage) return;
      await store.keepSite(scope, { siteId, address: home, language: "portuguese", hasSignIn: false });
    };
    expect(await store.checkNow(scope, siteId)).toBe(true);
    // checkNow writes the database's time, which is ahead of the test's when the steps before it are slow.
    web.time = Date.now() + 60_000;
    await pass(web);
    expect(web.fetched.filter((address) => address === lastPage)).toHaveLength(2);
    const found = (await store.search(scope, "bilhete custa reais", 5)).map(({ text }) => text).join();
    expect(found).toContain("dez reais");
    expect(await store.listProblems(scope)).toEqual([]);
    expect(await store.listSources(scope)).toMatchObject([{ nextCheckAt: null, lastError: null }]);
  },
);

it("goes on with the page of a site that the platform takes over: the same version, its correction and what is new", async () =>
{
  const scope = scopeOf();
  const siteId = await siteOf(scope);
  const web = new FakeWeb();
  const prices = `<h1>Bilhetes</h1><p>O bilhete custa dez reais.</p>`;
  const html = (body: string): string => `<title>Museu</title><body>${body}</body>`;
  web.pages.set(home, { html: html(`${prices}<script>var segredo = 1;</script>`) });
  await pass(web);
  const found = (await store.search(scope, "bilhete custa reais", 5))[0];
  await store.addNote(scope, {
    text: "O bilhete custa doze reais.",
    language: "portuguese",
    replaces: { key: found?.key ?? "", version: 1 },
  });
  const site = { siteId, address: home, language: "portuguese" } as const;
  await store.keepSite(scope, { ...site, hasSignIn: false });
  const keep = (body: string): ReturnType<typeof store.keepSitePage> =>
  {
    const { page } = sitePage({ url: `${home}index.html?utm_source=x`, html: html(body) }, site);
    if (page === null) throw new Error("The page says nothing");
    return store.keepSitePage(scope, siteId, page, null);
  };
  const corrected = async (): Promise<unknown> => await store.read(scope, found?.key ?? "");
  const before = await corrected();
  expect(await keep(prices)).toMatchObject({ changed: false, state: "ANSWERS" });
  expect(await corrected()).toEqual(before);
  expect(JSON.stringify(before)).toContain("doze reais");
  // What is added to the page is learned, and the correction keeps its place.
  expect((await keep(`${prices}<h1>Horários</h1><p>O museu abre às nove.</p>`)).changed).toBe(true);
  expect((await store.search(scope, "museu abre nove", 5))[0]?.text).toContain("abre às nove");
  expect(JSON.stringify(await corrected())).toContain("doze reais");
  expect((await store.listDocuments(scope, siteId, null)).documents).toHaveLength(1);
});

it("keeps the query of a start address that says which page it is", async () =>
{
  const scope = scopeOf();
  const address = `${home}portal.php?id=3`;
  const siteId = await store.addSource(scope, { kind: "SITE", address, language: "portuguese" });
  const web = new FakeWeb();
  web.pages.set(address, page("Portal", "Bem-vindo ao museu dos trens.", []));
  await pass(web);
  expect(web.fetched).toEqual([address]);
  expect((await store.listDocuments(scope, siteId, null)).documents.map((document) => document.address))
    .toEqual(["https://exemplo.test#footer", address]);
});

function textOf(name: string): string
{
  return `Texto próprio da página ${name}, que só ela diz, com palavras que nenhuma outra tem.`;
}

it("follows a link with a query, and two pages that differ only in it are two documents", async () =>
{
  const scope = scopeOf();
  const sourceId = await siteOf(scope);
  const web = new FakeWeb();
  web.pages.set(
    home,
    page("Início", "Bem-vindo.", ["/noticia.php?id=12", "/noticia.php?id=13&utm_source=x"]),
  );
  web.pages.set(`${home}noticia.php?id=12`, page("Doze", textOf("doze"), []));
  web.pages.set(`${home}noticia.php?id=13`, page("Treze", textOf("treze"), []));
  await pass(web);
  expect((await documentsOf(sourceId)).map((row) => row.address)).toEqual([
    "https://exemplo.test#footer",
    "https://exemplo.test/",
    `${home}noticia.php?id=12`,
    `${home}noticia.php?id=13`,
  ]);
});

it("reads a site bigger than one check over several, and stops answering with a page only when the round has ended", async () =>
{
  const scope = scopeOf();
  const sourceId = await siteOf(scope);
  const web = new FakeWeb();
  const names = ["um", "dois", "tres", "quatro", "cinco"];
  const menu = (shown: readonly string[]): FakePage =>
    page("Início", "Bem-vindo.", shown.map((name) => `/${name}`));
  web.pages.set(home, menu(names));
  for (const name of names) web.pages.set(`${home}${name}`, page(name, textOf(name), []));
  await pass(web);
  expect((await documentsOf(sourceId)).filter((row) => !row.removed)).toHaveLength(7);
  expect((await store.listSources(scope))[0]?.round).toBeNull();
  // The next round reads two pages at a time, and the home no longer links the last one.
  web.pages.set(home, menu(names.slice(0, 4)));
  const slices = checkSettings({ maxPages: 2 });
  web.time += 3600 * 1000 + 1;
  const first = await pass(web, [], slices);
  expect(first).toMatchObject({ pages: 2, removed: 0 });
  expect((await store.listSources(scope))[0]?.round).toMatchObject({ read: 2 });
  web.time += 301 * 1000;
  expect(await pass(web, [], slices)).toMatchObject({ pages: 2, removed: 0 });
  web.time += 301 * 1000;
  const last = await pass(web, [], slices);
  expect(last.removed).toBe(1);
  expect((await documentsOf(sourceId)).filter((row) => row.removed).map((row) => row.address)).toEqual([
    `${home}cinco`,
  ]);
  const source = await sourceOf(sourceId);
  expect((await store.listSources(scope))[0]?.round).toBeNull();
  expect(source.nextCheckAt?.getTime() ?? 0).toBeGreaterThanOrEqual(web.time + 3600 * 1000);
});

it("leaves an endless kind of page after a run with nothing new, and reads every other page", async () =>
{
  const scope = scopeOf();
  const sourceId = await siteOf(scope);
  const web = new FakeWeb();
  const months = [1, 2, 3, 4, 5, 6, 7, 8];
  web.pages.set(
    home,
    page("Início", "Bem-vindo.", [
      ...months.map((month) => `/agenda?mes=${String(month)}`),
      "/sobre",
      "/contato",
    ]),
  );
  for (const month of months)
  {
    web.pages.set(
      `${home}agenda?mes=${String(month)}`,
      page(`Janeiro ${String(month)}`, "Nenhum evento.", []),
    );
  }
  web.pages.set(`${home}sobre`, page("Sobre", textOf("sobre"), []));
  web.pages.set(`${home}contato`, page("Contato", textOf("contato"), []));
  await pass(web, [], checkSettings({ groupIdlePages: 2, newTextCharacters: 20 }));
  const calendar = web.fetched.filter((address) => address.includes("/agenda"));
  expect(calendar).toEqual([`${home}agenda?mes=1`, `${home}agenda?mes=2`]);
  expect(web.fetched).toContain(`${home}sobre`);
  expect(web.fetched).toContain(`${home}contato`);
  const problems = await store.listProblems(scope);
  expect(problems.map((problem) => problem.address)).toEqual([`${home}agenda?mes`]);
  expect(problems[0]?.reason).toContain("Stopped following");
  expect((await store.listSources(scope)).find((source) => source.id === sourceId)?.leftOut).toEqual([
    { code: "GROUP_LEFT", address: `${home}agenda?mes` },
  ]);
  expect((await documentsOf(sourceId)).map((row) => row.address)).toContain(`${home}contato`);
  // The months fill up: the next round follows them, and what was said of the kind is over.
  for (const month of months)
  {
    web.pages.set(
      `${home}agenda?mes=${String(month)}`,
      page(`Janeiro ${String(month)}`, textOf(`mês ${String(month)}`), []),
    );
  }
  web.time += 3600 * 1000 + 1;
  await pass(web, [], checkSettings({ groupIdlePages: 2, newTextCharacters: 20 }));
  expect(await store.listProblems(scope)).toEqual([]);
  expect((await store.listSources(scope)).find((source) => source.id === sourceId)?.leftOut).toEqual([]);
});

it("reads a whole site of one kind of page, bigger than the number that ends a run, and again in the next round", async () =>
{
  const scope = scopeOf();
  const sourceId = await siteOf(scope);
  const web = new FakeWeb();
  const numbers = Array.from({ length: 12 }, (_, index) => index + 1);
  web.pages.set(
    home,
    page("Início", "Bem-vindo.", numbers.map((number) => `/noticia.php?id=${String(number)}`)),
  );
  for (const number of numbers)
  {
    web.pages.set(
      `${home}noticia.php?id=${String(number)}`,
      page(`Notícia ${String(number)}`, textOf(`notícia ${String(number)}`), []),
    );
  }
  const settings = checkSettings({ groupIdlePages: 3, newTextCharacters: 20 });
  expect(await pass(web, [], settings)).toMatchObject({ pages: 13, changed: 13 });
  expect(await store.listProblems(scope)).toEqual([]);
  expect((await documentsOf(sourceId)).filter((row) => !row.removed)).toHaveLength(14);
  // Nothing changed: unchanged is not the same as nothing new, so every page is read again.
  web.time += 3600 * 1000 + 1;
  expect(await pass(web, [], settings)).toMatchObject({ pages: 13, changed: 0 });
  expect(await store.listProblems(scope)).toEqual([]);
});

it("leaves no queue behind when a site that was half read is removed", async () =>
{
  const scope = scopeOf();
  const sourceId = await siteOf(scope);
  const web = new FakeWeb();
  threePages(web);
  await pass(web, [], checkSettings({ maxPages: 1 }));
  const held = async (): Promise<number> =>
    (await owner.query<CountRow>(`SELECT count(*)::int AS count FROM site_address WHERE source_id = $1`, [
      sourceId,
    ]))
      .rows[0]?.count ?? 0;
  expect(await held()).toBeGreaterThan(0);
  await store.removeSource(scope, sourceId);
  expect(await held()).toBe(0);
});

const regulation = `${home}arquivos/regulamento.pdf`;

it("reads the files that a site's pages link to as documents of the site, again only when they changed, and stops answering with one that is no longer linked", async () =>
{
  const scope = scopeOf();
  const sourceId = await siteOf(scope);
  const web = new FakeWeb();
  web.pages.set(home, page("Início", textOf("início"), [regulation]));
  const files = new FakeFiles();
  files.files.set(regulation, pdfOf("regulamento"));
  files.conversion = { markdown: manualMarkdown, pageCount: 2, scannedPages: [] };
  const failures: unknown[] = [];
  await pass(web, failures, checkSettings(), files.dependencies());
  expect(failures).toEqual([]);
  expect((await documentsOf(sourceId)).map((row) => row.address)).toContain(regulation);
  expect(files.converted).toHaveLength(1);
  const hits = await store.search(scope, "quanto custa o ingresso", 5);
  expect(hits[0]).toMatchObject({ address: regulation });
  // The site is a site: its content type is not the one of its file.
  expect((await store.listSources(scope)).find((source) => source.id === sourceId)?.contentType).toBeNull();
  // The next round finds the same file: it is fetched again and not converted again.
  web.time += 3600 * 1000 + 1;
  await pass(web, failures, checkSettings(), files.dependencies());
  expect(files.fetched).toEqual([regulation, regulation]);
  expect(files.converted).toHaveLength(1);
  // The site stops linking to it: at the end of that round it stops answering.
  web.pages.set(home, page("Início", textOf("início"), []));
  web.time += 3600 * 1000 + 1;
  await pass(web, failures, checkSettings(), files.dependencies());
  expect(failures).toEqual([]);
  expect((await documentsOf(sourceId)).find((row) => row.address === regulation)?.removed).toBe(true);
  expect(await store.search(scope, "quanto custa o ingresso", 5)).toEqual([]);
});

it("tells the owner of a file of a site that cannot be read, and of one that is gone, and a gone file stops answering", async () =>
{
  const scope = scopeOf();
  const sourceId = await siteOf(scope);
  const web = new FakeWeb();
  const gone = `${home}arquivos/antigo.pdf`;
  web.pages.set(home, page("Início", textOf("início"), [regulation, gone]));
  const files = new FakeFiles();
  files.files.set(regulation, pdfOf("regulamento"));
  files.files.set(gone, pdfOf("antigo"));
  files.conversion = { markdown: manualMarkdown, pageCount: 2, scannedPages: [] };
  const failures: unknown[] = [];
  await pass(web, failures, checkSettings(), files.dependencies());
  expect((await documentsOf(sourceId)).filter((row) => !row.removed).map((row) => row.address)).toContain(
    gone,
  );
  // The site says the old file is gone but still links to it; the other one cannot be converted.
  files.files.delete(gone);
  files.conversion = new PdfConversionError("Docling conversion timed out");
  files.files.set(regulation, pdfOf("regulamento, outra versão"));
  web.time += 3600 * 1000 + 1;
  await pass(web, failures, checkSettings(), files.dependencies());
  expect(failures).toEqual([]);
  const problems = await store.listProblems(scope);
  expect(problems.find((problem) => problem.address === gone)?.reason).toBe(problemReasons.fileGone);
  expect(problems.find((problem) => problem.address === regulation)?.reason).toBe(
    notConvertedReason("Docling conversion timed out"),
  );
  const rows = await documentsOf(sourceId);
  expect(rows.find((row) => row.address === gone)?.removed).toBe(true);
  // What the other one said before keeps answering.
  expect(rows.find((row) => row.address === regulation)?.removed).toBe(false);
});

it("reads no more files in a round than the setting says, and tells how many were left", async () =>
{
  const scope = scopeOf();
  const sourceId = await siteOf(scope);
  const web = new FakeWeb();
  const names = ["a", "b", "c"].map((name) => `${home}arquivos/${name}.pdf`);
  web.pages.set(home, page("Início", textOf("início"), names));
  const files = new FakeFiles();
  for (const name of names) files.files.set(name, pdfOf(name));
  files.conversion = { markdown: manualMarkdown, pageCount: 2, scannedPages: [] };
  const failures: unknown[] = [];
  await pass(web, failures, checkSettings({ siteFilesMax: 1 }), files.dependencies());
  expect(failures).toEqual([]);
  expect(files.converted).toHaveLength(1);
  expect((await documentsOf(sourceId)).map((row) => row.address)).toContain(names[0]);
  expect((await documentsOf(sourceId)).map((row) => row.address)).not.toContain(names[1]);
  expect((await store.listProblems(scope)).map((problem) => problem.reason)).toContain(
    filesLeftOutReason(1, 2),
  );
  expect((await store.listSources(scope)).find((source) => source.id === sourceId)?.leftOut).toEqual([
    { code: "ROUND_FULL", address: null },
  ]);
});

it("reads a big site's files over several checks, the round ending only when the files are read too", async () =>
{
  const scope = scopeOf();
  const sourceId = await siteOf(scope);
  const web = new FakeWeb();
  const names = ["a", "b", "c"].map((name) => `${home}arquivos/${name}.pdf`);
  web.pages.set(home, page("Início", textOf("início"), names));
  web.pages.set(`${home}velha`, page("Velha", textOf("velha"), []));
  const files = new FakeFiles();
  for (const name of names) files.files.set(name, pdfOf(name));
  files.conversion = { markdown: manualMarkdown, pageCount: 2, scannedPages: [] };
  // The converter is busy with someone else for the first check: the files wait, and the round stays open.
  files.lock = { tryAcquire: () => Promise.resolve(null) };
  const failures: unknown[] = [];
  await pass(web, failures, checkSettings(), files.dependencies());
  expect(files.converted).toHaveLength(0);
  expect((await store.listSources(scope)).find((source) => source.id === sourceId)?.round).toMatchObject({
    read: 1,
  });
  expect((await sourceOf(sourceId)).nextCheckAt).not.toBeNull();
  files.lock = freeLock;
  web.time += 301 * 1000;
  await pass(web, failures, checkSettings(), files.dependencies());
  expect(failures).toEqual([]);
  expect(files.converted).toHaveLength(3);
  expect((await store.listSources(scope)).find((source) => source.id === sourceId)?.round).toBeNull();
});
