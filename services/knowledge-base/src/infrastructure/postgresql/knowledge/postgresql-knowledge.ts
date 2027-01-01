import { type Kysely, type RawBuilder, sql } from "kysely";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type {
  Correction,
  DocumentList,
  DocumentPage,
  PassageHit,
  PassageInVersion,
  PassageNeighbour,
  PassageParent,
  PassageRead,
  ReplacedPassage,
  ReplacedState,
} from "../../../domain/entities/passage.ts";
import { replacedStates, type SourceLanguage, sourceLanguages } from "../../../domain/entities/passage.ts";
import { CorrectionHasItsOwnAgentsError } from "../../../domain/exceptions/correction-has-its-own-agents-error.ts";
import { PassageNotInVersionError } from "../../../domain/exceptions/passage-not-in-version-error.ts";
import { SiteNotKeptError } from "../../../domain/exceptions/site-not-kept-error.ts";
import { SiteTakenError } from "../../../domain/exceptions/site-taken-error.ts";
import { SourceNeedsAgentsError } from "../../../domain/exceptions/source-needs-agents-error.ts";
import { SourceNotReadHereError } from "../../../domain/exceptions/source-not-read-here-error.ts";
import type {
  AddedUpload,
  DecidedVersion,
  IKnowledgeRepository,
  KeepResult,
  KeptThing,
  KeptUnread,
  KnowledgeScope,
  LeftOut,
  NoteToAdd,
  Original,
  PageDecision,
  RoundProgress,
  SavedSitePage,
  SavedVersion,
  SeenPassage,
  SitePageToSave,
  SiteToKeep,
  SourceProblemSummary,
  SourceSummary,
  SourceToAdd,
  ThingToKeep,
  UnansweredKind,
  UnansweredQuestionSummary,
  UnansweredToRecord,
  UploadToAdd,
  UsedPassage,
  VersionToSave,
  WaitingVersion,
} from "../../../domain/repositories/i-knowledge-repository.ts";
import { unansweredKinds } from "../../../domain/repositories/i-knowledge-repository.ts";
import type {
  CheckEnd,
  ClaimedSource,
  FirstLoadSource,
  IKnowledgeSchedule,
  RoundAddress,
} from "../../../domain/repositories/i-knowledge-schedule.ts";
import { parseDocumentKey, parsePassageKey, passageKey } from "../../../domain/services/passage-key.ts";
import { knownProblemCode } from "../../../domain/services/problem-reasons.ts";
import { siteFileGroup } from "../../../domain/services/site-addresses.ts";
import type { DB } from "../generated/database.ts";
import { inScope } from "../tenant-transaction.ts";

/** The most a passage's text carries in a search: the rest is read by its key. */
export const searchTextLimit = 900;
/** The most a passage's text carries beside the passage that was read. */
export const neighbourTextLimit = 2400;
/** The most a passage's text carries when it is read by its key. */
export const readTextLimit = 12000;
/** A page of a document holds at most this many passages... */
export const documentPagePassages = 50;
/** ...and about this many characters of text: a passage is never cut, so one that is larger goes out alone. */
export const documentPageCharacters = 12000;
/** A list of documents holds this many to a page. */
export const documentListPageSize = 100;
/** How many headings above a passage a read follows. */
const maximumParentDepth = 12;
/** The most the address of a source may have, by the check of its column. */
const longestAddress = 2000;
/** How many different words of a question a search weighs. */
const maximumQuestionWords = 24;

/** The text configuration of each language: the same ones the generated column of a passage is built with. */
const configurations: Readonly<Record<string, string>> = {
  portuguese: "portuguese_unaccent",
  english: "english_unaccent",
  simple: "simple_unaccent",
};

/** Where the next page of a document starts: the version being read, and the last passage given. */
const DocumentCursorSchema = z.strictObject({ version: z.uuid(), ordinal: z.int().min(0) });

function encodeCursor(versionId: string, ordinal: number): string
{
  return Buffer.from(JSON.stringify({ version: versionId, ordinal })).toString("base64url");
}

function decodeCursor(cursor: string): z.infer<typeof DocumentCursorSchema> | null
{
  try
  {
    const parsed = DocumentCursorSchema.safeParse(
      JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")),
    );
    return parsed.success ? parsed.data : null;
  }
  catch
  {
    return null;
  }
}

const DocumentListCursorSchema = z.strictObject({ after: z.string().min(1).max(2000) });

interface DocumentListRow
{
  readonly id: string;
  readonly address: string;
  readonly title: string | null;
  readonly version: number;
  readonly characters: number;
}

interface DocumentVersionRow
{
  readonly kept: boolean;
  readonly address: string;
  readonly title: string | null;
  readonly versionId: string;
  readonly version: number;
  readonly closed: boolean;
}

interface DocumentPassageRow
{
  readonly path: string;
  readonly ordinal: number;
  readonly heading: string | null;
  readonly text: string;
  readonly scanned: boolean;
  readonly page: number | null;
}

interface WaitingRow
{
  readonly versionId: string;
  readonly address: string;
  readonly title: string | null;
  readonly fetchedAt: Date | string;
  readonly text: string | null;
  readonly confirmedText: string | null;
}

interface FirstLoadRow
{
  readonly platformId: string;
  readonly tenantId: string;
  readonly sourceId: string;
  readonly kind: string;
}

interface CountRow
{
  readonly total: number;
}

interface PassageRow
{
  readonly documentId: string;
  readonly path: string;
  readonly parentPath: string | null;
  readonly ordinal: number;
  readonly versionId: string;
  readonly heading: string | null;
  readonly text: string;
  readonly scanned: boolean;
  readonly kept: boolean;
  readonly address: string;
  readonly version: number;
  /** Only a note has them: who said it, and when this version of it was written. */
  readonly saidById: string | null;
  readonly saidAt: Date | string | null;
  readonly page: number | null;
  /** Only a note that corrects a passage has them. */
  readonly replacesKey: string | null;
  readonly replacesVersion: number | null;
  readonly replacedState: string | null;
}

/** A note that corrects a passage. */
interface CorrectionRow extends PassageRow
{
  readonly sourceId: string;
  readonly replacesKey: string;
}

/** What a list of sources says of a note. */
interface NoteRow
{
  readonly sourceId: string;
  readonly text: string;
  readonly replacesKey: string | null;
  readonly replacesVersion: number | null;
  readonly replacedState: string | null;
}

/** The columns that say what a note corrects. */
type ReplacedColumns = Pick<PassageRow, "replacedState" | "replacesKey" | "replacesVersion">;

/** The hash of the bytes a version was read from. */
interface OriginalHashRow
{
  readonly hash: string;
}

interface ClaimedRow
{
  readonly id: string;
  readonly kind: string;
  readonly address: string;
  readonly language: string;
  readonly checkIntervalSeconds: number;
  readonly needsBrowser: boolean;
  readonly uploadLink: string | null;
  readonly keptAt: Date | string | null;
}

type KeptUnreadRow = Pick<KeptRow, "address" | "lastError" | "nextCheckAt">;

interface KeptRow
{
  readonly id: string;
  readonly kind: string;
  readonly address: string;
  readonly title: string | null;
  readonly createdAt: Date | string;
  readonly answers: boolean;
  readonly nextCheckAt: Date | string | null;
  readonly lastError: string | null;
}

/** Only the Runtime's own ids are uuids that own something; a platform's id of a person may be any text. */
function ownerOf(id: string): readonly string[]
{
  return z.uuid().safeParse(id).success ? [id] : [];
}

/** What an owner keeps, which the transaction has to name for these rows to be there at all. */
async function eraseKept(
  transaction: Kysely<DB>,
  scope: KnowledgeScope,
  owners: readonly string[],
): Promise<bigint>
{
  if (owners.length === 0) return 0n;
  const kept = await transaction.deleteFrom("source")
    .where("platformId", "=", scope.platformId).where("tenantId", "=", scope.tenantId)
    .where("ownerId", "in", owners).executeTakeFirst();
  return kept.numDeletedRows;
}

function claimedOf(row: ClaimedRow, heldUntil: Date): ClaimedSource
{
  return {
    id: row.id,
    kind: row.kind === "FILE" ? "FILE" : "SITE",
    address: row.address,
    language: sourceLanguageOf(row.language),
    checkIntervalSeconds: row.checkIntervalSeconds,
    needsBrowser: row.needsBrowser,
    uploadLink: row.uploadLink,
    keptAt: row.keptAt === null ? null : new Date(row.keptAt),
    heldUntil,
  };
}

/** The columns of an unanswered question that name the passages that disagreed. */
interface DisagreementColumns
{
  readonly passageFirstKey: string | null;
  readonly passageFirstVersion: number | null;
  readonly passageSecondKey: string | null;
  readonly passageSecondVersion: number | null;
}

/** A text cut to a limit, and whether it was cut. */
interface CutText
{
  readonly text: string;
  readonly truncated: boolean;
}

/** A row with the rank the search gave it. */
interface RankedRow extends PassageRow
{
  readonly rank: number;
}

interface RankedPassage
{
  readonly rank: number;
  readonly row: PassageRow;
}

interface ParentRow
{
  readonly heading: string | null;
  readonly parentPath: string | null;
}

/** The distinct words of a question, at most as many as a search weighs. */
function wordsOf(question: string): readonly string[]
{
  const words = question.match(/[\p{L}\p{N}]+/gu) ?? [];
  return [...new Set(words.map((word) => word.toLowerCase()))].slice(0, maximumQuestionWords);
}

function cut(text: string, limit: number): CutText
{
  if (text.length <= limit) return { text, truncated: false };
  const end = text.lastIndexOf(" ", limit);
  return { text: text.slice(0, end > limit / 2 ? end : limit).trimEnd(), truncated: true };
}

/**
 * How the passage that the note `s` corrects is now: the text that answers at its path against the text the owner read.
 * A key is `d_`, the id of the document, a slash and the path, and only a key read that way is ever kept.
 */
const replacedState = sql<string | null>`CASE WHEN s.replaces_key IS NULL THEN NULL ELSE coalesce((
    SELECT CASE WHEN now_there.text = as_read.text THEN 'SAME' ELSE 'CHANGED' END
    FROM document rd
    JOIN source rs ON rs.id = rd.source_id AND rs.removed_at IS NULL
    JOIN document_version open_one ON open_one.document_id = rd.id AND open_one.closed_at IS NULL
    JOIN passage now_there ON now_there.version_id = open_one.id AND now_there.path = substr(s.replaces_key, 40)
    LEFT JOIN document_version read_one ON read_one.document_id = rd.id AND read_one.number = s.replaces_version
      AND read_one.confirmed_at IS NOT NULL
    LEFT JOIN passage as_read ON as_read.version_id = read_one.id AND as_read.path = now_there.path
    WHERE rd.id = substr(s.replaces_key, 3, 36)::uuid AND rd.removed_at IS NULL
      AND rd.platform_id = s.platform_id AND rd.tenant_id = s.tenant_id
  ), 'GONE') END`;

/** The columns of a passage `p`, with its version `v`, its document `d` and its source `s`, as PassageRow names them. */
const passageColumns =
  sql`p.document_id, p.path, p.parent_path, p.ordinal, p.version_id, p.heading, p.text, p.scanned,
  p.page, d.address, v.number AS version, s.owner_id IS NOT NULL AS kept,
  CASE WHEN s.kind = 'NOTE' THEN s.said_by_id END AS said_by_id,
  CASE WHEN s.kind = 'NOTE' THEN v.fetched_at END AS said_at,
  s.replaces_key, s.replaces_version, ${replacedState} AS replaced_state`;

function replacedStateOf(state: string): ReplacedState
{
  const known = replacedStates.find((candidate) => candidate === state);
  if (known === undefined) throw new Error(`Unknown state of a corrected passage ${state}`);
  return known;
}

function replacedOf(
  { replacedState: state, replacesKey, replacesVersion }: ReplacedColumns,
): ReplacedPassage | null
{
  if (replacesKey === null || replacesVersion === null || state === null) return null;
  return { key: replacesKey, version: replacesVersion, state: replacedStateOf(state) };
}

/** The notes in force that correct each of these passages, by the passage's key, the oldest first. */
async function correctionsOf(
  transaction: Kysely<DB>,
  scope: KnowledgeScope,
  keys: readonly string[],
): Promise<ReadonlyMap<string, readonly CorrectionRow[]>>
{
  const byKey = new Map<string, CorrectionRow[]>();
  if (keys.length === 0) return byKey;
  const { rows } = await sql<CorrectionRow>`
    SELECT s.id AS source_id, ${passageColumns}
    FROM source s
    JOIN document d ON d.source_id = s.id AND d.removed_at IS NULL
    JOIN document_version v ON v.document_id = d.id AND v.closed_at IS NULL
    JOIN passage p ON p.version_id = v.id
    WHERE s.platform_id = ${scope.platformId} AND s.tenant_id = ${scope.tenantId}
      AND s.replaces_key IN (${sql.join(keys)}) AND s.removed_at IS NULL AND ${answersFor(scope)}
    ORDER BY s.created_at, s.id`.execute(transaction);
  for (const row of rows) byKey.set(row.replacesKey, [...byKey.get(row.replacesKey) ?? [], row]);
  return byKey;
}

function correctionOf(row: CorrectionRow): Correction
{
  return { sourceId: row.sourceId, key: passageKey(row.documentId, row.path) };
}

/**
 * The passage that a note corrects, checked: it was in that version of its document, which may be closed by now. A note
 * never corrects itself.
 */
async function assertReplaceable(
  transaction: Kysely<DB>,
  scope: KnowledgeScope,
  { key, version }: PassageInVersion,
  noteId: string | null,
): Promise<string>
{
  const parsed = parsePassageKey(key);
  if (parsed === null) throw new PassageNotInVersionError();
  const found = await transaction.selectFrom("passage")
    .innerJoin("documentVersion", "documentVersion.id", "passage.versionId")
    .innerJoin("document", "document.id", "documentVersion.documentId")
    // A note is the customer's, and would say to everybody what one person keeps.
    .innerJoin(
      "source",
      (join) => join.onRef("source.id", "=", "document.sourceId").on("source.ownerId", "is", null),
    )
    .select("document.sourceId")
    .where("document.platformId", "=", scope.platformId).where("document.tenantId", "=", scope.tenantId)
    .where("document.id", "=", parsed.documentId).where("documentVersion.number", "=", version)
    .where("documentVersion.confirmedAt", "is not", null)
    .where("passage.path", "=", parsed.path).executeTakeFirst();
  if (found === undefined || found.sourceId === noteId) throw new PassageNotInVersionError();
  return found.sourceId;
}

/** Whom a source answers for, as its two columns keep it. */
interface SourceAgents
{
  /** Null says every agent. */
  readonly agentIds: string[] | null;
  /** The agents that a source for every agent leaves out. */
  readonly exceptAgentIds: string[];
  /** Only the team finds the source. A correction takes it from the source it corrects. */
  readonly teamOnly: boolean;
}

function agentsOfSource(transaction: Kysely<DB>, sourceId: string): Promise<SourceAgents>
{
  return transaction.selectFrom("source").select(["agentIds", "exceptAgentIds", "teamOnly"]).where(
    "id",
    "=",
    sourceId,
  )
    .executeTakeFirstOrThrow();
}

/** The sites that the platform keeps, with the notes that correct their passages and the notes that correct those. */
function keptByPlatform(scope: KnowledgeScope): RawBuilder<unknown>
{
  return sql`
    WITH RECURSIVE kept(id) AS (
      SELECT site.id FROM source site
      WHERE site.platform_id = ${scope.platformId} AND site.tenant_id = ${scope.tenantId}
        AND site.kind = 'SITE' AND site.site_has_sign_in IS NOT NULL
      UNION
      SELECT note.id FROM source note
      JOIN kept ON note.kind = 'NOTE'
        AND note.platform_id = ${scope.platformId} AND note.tenant_id = ${scope.tenantId}
        AND note.replaces_key ~ '^d_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/'
        AND substr(split_part(note.replaces_key, '/', 1), 3)::uuid
          IN (SELECT d.id FROM document d WHERE d.source_id = kept.id)
    )`;
}

/** The source and the notes that correct its passages, and the notes that correct those. */
function withCorrections(scope: KnowledgeScope, sourceId: string): RawBuilder<unknown>
{
  return sql`
    WITH RECURSIVE corrected(id) AS (
      SELECT ${sourceId}::uuid
      UNION
      SELECT note.id FROM source note
      JOIN corrected ON note.kind = 'NOTE'
        AND note.platform_id = ${scope.platformId} AND note.tenant_id = ${scope.tenantId}
        AND note.replaces_key ~ '^d_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/'
        AND substr(split_part(note.replaces_key, '/', 1), 3)::uuid
          IN (SELECT d.id FROM document d WHERE d.source_id = corrected.id)
    )`;
}

/**
 * Gives a source its agents, and the same ones to the notes that correct its passages and to the notes that correct
 * those: a correction left behind would tell an agent what the source no longer tells it.
 */
async function giveAgents(
  transaction: Kysely<DB>,
  scope: KnowledgeScope,
  sourceId: string,
  { agentIds, exceptAgentIds }: SourceAgents,
): Promise<void>
{
  await sql`
    ${withCorrections(scope, sourceId)}
    UPDATE source SET agent_ids = ${agentIds}::text[], except_agent_ids = ${exceptAgentIds}::text[]
    WHERE id IN (SELECT id FROM corrected)
      AND platform_id = ${scope.platformId} AND tenant_id = ${scope.tenantId}`.execute(transaction);
}

/** Makes a source, and the notes that correct it, for the team only or for everybody, at once: nothing is read again. */
async function giveTeamOnly(
  transaction: Kysely<DB>,
  scope: KnowledgeScope,
  sourceId: string,
  teamOnly: boolean,
): Promise<void>
{
  await sql`
    ${withCorrections(scope, sourceId)}
    UPDATE source SET team_only = ${teamOnly}
    WHERE id IN (SELECT id FROM corrected)
      AND platform_id = ${scope.platformId} AND tenant_id = ${scope.tenantId}`.execute(transaction);
}

/** Said only when it is so, which leaves everything else as it was for who reads it. */
function keptOf({ kept }: Pick<PassageRow, "kept">): Pick<PassageHit, "kept">
{
  return kept ? { kept } : {};
}

function hitOf(row: PassageRow, limit: number, corrections: readonly CorrectionRow[]): PassageHit
{
  const { text, truncated } = cut(row.text, limit);
  return {
    key: passageKey(row.documentId, row.path),
    address: row.address,
    version: row.version,
    heading: row.heading,
    text,
    truncated,
    scanned: row.scanned,
    saidBy: row.saidById,
    saidAt: row.saidAt === null ? null : new Date(row.saidAt).toISOString(),
    page: row.page,
    replaces: replacedOf(row),
    correctedBy: corrections.map(correctionOf),
    ...keptOf(row),
  };
}

function neighbourOf(row: PassageRow | undefined): PassageNeighbour | null
{
  if (row === undefined) return null;
  const { text, truncated } = cut(row.text, neighbourTextLimit);
  const { heading, scanned, version } = row;
  const key = passageKey(row.documentId, row.path);
  return { key, version, heading, text, truncated, scanned, ...keptOf(row) };
}

/** The Knowledge Base in PostgreSQL: every call runs in one transaction that names its tenant, so row-level security holds. */
export class PostgreSqlKnowledge implements IKnowledgeRepository, IKnowledgeSchedule
{
  constructor(private readonly database: Kysely<DB>)
  {}

  public search(scope: KnowledgeScope, question: string, limit: number): Promise<readonly PassageHit[]>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const present = await transaction.selectFrom("source").select("language").distinct().where(
        "removedAt",
        "is",
        null,
      )
        .execute();
      const hits: RankedPassage[] = [];
      for (const { language } of present)
      {
        const configuration = configurations[language];
        if (configuration === undefined || !sourceLanguages.some((known) => known === language)) continue;
        // A question is words, and a passage that has some of them answers it: each word makes its own query, joined by
        // "or", and the rank puts first the passages that have the most of them, shorter ones ahead of longer ones that
        // only mention them. Stop words fall away in the language's configuration.
        const regconfig = sql`${sql.lit("services_knowledge." + configuration)}::regconfig`;
        const words = wordsOf(question).map((word) => sql`plainto_tsquery(${regconfig}, ${word})`);
        if (words.length === 0) continue;
        const query = sql`(${sql.join(words, sql` || `)})`;
        const rows = await sql<RankedRow>`
          SELECT ${passageColumns}, ts_rank_cd(p.tsv, ${query}, 1) AS rank
          FROM passage p
          JOIN document_version v ON v.id = p.version_id AND v.closed_at IS NULL
          JOIN document d ON d.id = p.document_id AND d.removed_at IS NULL
          JOIN source s ON s.id = d.source_id AND s.removed_at IS NULL
          AND ${answersFor(scope)}
          WHERE p.language = ${language} AND p.tsv @@ ${query}
          ORDER BY rank DESC, p.document_id, p.ordinal
          LIMIT ${limit}`.execute(transaction);
        for (const row of rows.rows) hits.push({ rank: row.rank, row });
      }
      hits.sort((first, second) => second.rank - first.rank);
      const found = hits.slice(0, limit).map(({ row }) => row);
      const corrections = await correctionsOf(
        transaction,
        scope,
        found.map((row) => passageKey(row.documentId, row.path)),
      );
      // A note comes once, right before the first passage it corrects, though its own words matched too.
      const given = new Map<string, PassageHit>();
      const moved = new Set([...corrections.values()].flat().map((row) => correctionOf(row).key));
      for (const row of found)
      {
        const key = passageKey(row.documentId, row.path);
        const ofPassage = corrections.get(key) ?? [];
        for (const note of ofPassage)
        {
          const { key: noteKey } = correctionOf(note);
          if (!given.has(noteKey)) given.set(noteKey, hitOf(note, searchTextLimit, []));
        }
        if (ofPassage.length > 0 || !moved.has(key)) given.set(key, hitOf(row, searchTextLimit, ofPassage));
      }
      return [...given.values()];
    });
  }

  public read(scope: KnowledgeScope, key: string): Promise<PassageRead | null>
  {
    const parsed = parsePassageKey(key);
    if (parsed === null) return Promise.resolve(null);
    return inScope(this.database, scope, async (transaction) =>
    {
      const found = await sql<PassageRow>`
        SELECT ${passageColumns}
        FROM passage p
        JOIN document_version v ON v.id = p.version_id AND v.closed_at IS NULL
        JOIN document d ON d.id = p.document_id AND d.removed_at IS NULL
        JOIN source s ON s.id = d.source_id AND s.removed_at IS NULL
          AND ${answersFor(scope)}
        WHERE p.document_id = ${parsed.documentId} AND p.path = ${parsed.path}`.execute(transaction);
      const row = found.rows[0];
      if (row === undefined) return null;
      const parents: PassageParent[] = [];
      let parentPath = row.parentPath;
      while (parentPath !== null && parents.length < maximumParentDepth)
      {
        const parent = await sql<ParentRow>`
          SELECT heading, parent_path FROM passage WHERE version_id = ${row.versionId} AND path = ${parentPath}`
          .execute(transaction);
        const above = parent.rows[0];
        if (above === undefined) break;
        parents.unshift({ key: passageKey(row.documentId, parentPath), heading: above.heading });
        parentPath = above.parentPath;
      }
      const around = await sql<PassageRow>`
        SELECT p.document_id, p.path, p.parent_path, p.ordinal, p.version_id, p.heading, p.text, p.scanned,
          p.page, d.address, v.number AS version, ${row.kept}::boolean AS kept, NULL::text AS said_by_id, NULL::timestamptz AS said_at,
          NULL::text AS replaces_key, NULL::integer AS replaces_version, NULL::text AS replaced_state
        FROM passage p
        JOIN document_version v ON v.id = p.version_id
        JOIN document d ON d.id = p.document_id
        WHERE p.version_id = ${row.versionId} AND p.ordinal IN (${row.ordinal - 1}, ${row.ordinal + 1})`
        .execute(transaction);
      const corrections = (await correctionsOf(transaction, scope, [key])).get(key) ?? [];
      return {
        ...hitOf(row, readTextLimit, corrections),
        parents,
        corrections: corrections.map((note) => hitOf(note, readTextLimit, [])),
        previous: neighbourOf(around.rows.find((neighbour) => neighbour.ordinal === row.ordinal - 1)),
        next: neighbourOf(around.rows.find((neighbour) => neighbour.ordinal === row.ordinal + 1)),
      };
    });
  }

  public readDocument(
    scope: KnowledgeScope,
    document: string,
    cursor: string | null,
  ): Promise<DocumentPage | null>
  {
    const documentId = parseDocumentKey(document);
    const position = cursor === null ? null : decodeCursor(cursor);
    if (documentId === null || (cursor !== null && position === null)) return Promise.resolve(null);
    return inScope(this.database, scope, async (transaction) =>
    {
      // The document answers as `search` does: not when it is removed, nor when its source is.
      const found = await sql<DocumentVersionRow>`
        SELECT d.address, d.title, v.id AS version_id, v.number AS version, v.closed_at IS NOT NULL AS closed,
          s.owner_id IS NOT NULL AS kept
        FROM document d
        JOIN source s ON s.id = d.source_id AND s.removed_at IS NULL
          AND ${answersFor(scope)}
        JOIN document_version v ON v.document_id = d.id
          AND ${
            position === null
              ? sql`v.closed_at IS NULL`
              : sql`v.id = ${position.version} AND v.confirmed_at IS NOT NULL`
          }
        WHERE d.id = ${documentId} AND d.removed_at IS NULL`.execute(transaction);
      const row = found.rows[0];
      if (row === undefined) return null;
      const after = position?.ordinal ?? -1;
      const rows = await sql<DocumentPassageRow>`
        SELECT path, ordinal, heading, text, scanned, page FROM passage
        WHERE version_id = ${row.versionId} AND ordinal > ${after}
        ORDER BY ordinal LIMIT ${documentPagePassages + 1}`.execute(transaction);
      const given: DocumentPassageRow[] = [];
      let characters = 0;
      for (const passage of rows.rows)
      {
        if (given.length >= documentPagePassages) break;
        if (given.length > 0 && characters + passage.text.length > documentPageCharacters) break;
        given.push(passage);
        characters += passage.text.length;
      }
      const last = given.at(-1);
      const total = await sql<CountRow>`
        SELECT count(*)::int AS total FROM passage WHERE version_id = ${row.versionId}`.execute(transaction);
      const corrections = await correctionsOf(
        transaction,
        scope,
        given.map((passage) => passageKey(documentId, passage.path)),
      );
      return {
        address: row.address,
        title: row.title,
        version: row.version,
        current: !row.closed,
        ...keptOf(row),
        passages: given.map((passage) => ({
          key: passageKey(documentId, passage.path),
          heading: passage.heading,
          text: passage.text,
          scanned: passage.scanned,
          page: passage.page,
          correctedBy: (corrections.get(passageKey(documentId, passage.path)) ?? []).map(correctionOf),
        })),
        nextCursor: last !== undefined && rows.rows.length > given.length
          ? encodeCursor(row.versionId, last.ordinal)
          : null,
        totalPassages: total.rows[0]?.total ?? 0,
      };
    });
  }

  public listDocuments(scope: KnowledgeScope, sourceId: string, cursor: string | null): Promise<DocumentList>
  {
    const none: DocumentList = { documents: [], nextCursor: null };
    let after: string | null = null;
    if (cursor !== null)
    {
      try
      {
        const parsed = DocumentListCursorSchema.safeParse(
          JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")),
        );
        if (!parsed.success) return Promise.resolve(none);
        after = parsed.data.after;
      }
      catch
      {
        return Promise.resolve(none);
      }
    }
    if (!z.uuid().safeParse(sourceId).success) return Promise.resolve(none);
    const position = after;
    return inScope(this.database, scope, async (transaction) =>
    {
      // The documents answer as `search` does: not when they are removed, nor when their source is.
      const rows = await sql<DocumentListRow>`
        SELECT d.id, d.address, d.title, v.number AS version,
          (SELECT coalesce(sum(length(p.text)), 0)::int FROM passage p WHERE p.version_id = v.id) AS characters
        FROM document d
        JOIN source s ON s.id = d.source_id AND s.removed_at IS NULL
          AND ${answersFor(scope)}
        JOIN document_version v ON v.document_id = d.id AND v.closed_at IS NULL
        WHERE d.source_id = ${sourceId} AND d.removed_at IS NULL
          AND ${position === null ? sql`true` : sql`d.address > ${position}`}
        ORDER BY d.address LIMIT ${documentListPageSize + 1}`.execute(transaction);
      const page = rows.rows.slice(0, documentListPageSize);
      const last = page.at(-1);
      return {
        documents: page.map((row) => ({
          document: `d_${row.id}`,
          address: row.address,
          title: row.title,
          version: row.version,
          characters: row.characters,
        })),
        nextCursor: last !== undefined && rows.rows.length > page.length
          ? Buffer.from(JSON.stringify({ after: last.address })).toString("base64url")
          : null,
      };
    });
  }

  public addUpload(scope: KnowledgeScope, upload: UploadToAdd): Promise<AddedUpload>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      if (upload.replacesSourceId !== undefined)
      {
        // Only a file that was sent has a link, or no next check once it is read; one of the web is read from its address.
        const replaced = await transaction.updateTable("source").set({
          uploadLink: upload.link,
          language: upload.language,
          lastError: null,
          nextCheckAt: sql`now()`,
        }).where("platformId", "=", scope.platformId).where("tenantId", "=", scope.tenantId)
          .where("id", "=", upload.replacesSourceId).where("kind", "=", "FILE").where("removedAt", "is", null)
          .where((where) => where.or([where("uploadLink", "is not", null), where("nextCheckAt", "is", null)]))
          .executeTakeFirst();
        return { sourceId: upload.replacesSourceId, added: replaced.numUpdatedRows > 0n };
      }
      return addOrRestore(transaction, scope, {
        kind: "FILE",
        address: upload.name,
        language: upload.language,
        uploadLink: upload.link,
        ...(upload.agentIds === undefined ? {} : { agentIds: upload.agentIds }),
      });
    });
  }

  public addSource(scope: KnowledgeScope, source: SourceToAdd): Promise<string>
  {
    return inScope(
      this.database,
      scope,
      async (transaction) => (await addOrRestore(transaction, scope, source)).sourceId,
    );
  }

  public keepSite(scope: KnowledgeScope, site: SiteToKeep): Promise<void>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const existing = await transaction.selectFrom("source").select([
        "kind",
        "address",
        "language",
        "removedAt",
        "siteHasSignIn",
      ])
        .where("platformId", "=", scope.platformId).where("tenantId", "=", scope.tenantId)
        .where("id", "=", site.siteId).forUpdate().executeTakeFirst();
      const takesOver = existing !== undefined && existing.siteHasSignIn === null;
      if (takesOver && (existing.kind !== "SITE" || existing.removedAt !== null))
      {
        throw new SiteTakenError("id");
      }
      const holder = await transaction.selectFrom("source").select(["id", "removedAt"])
        .where("platformId", "=", scope.platformId).where("tenantId", "=", scope.tenantId)
        .where("kind", "=", "SITE").where("address", "=", site.address).where("ownerId", "is", null)
        .where("id", "!=", site.siteId)
        .forUpdate().executeTakeFirst();
      if (holder !== undefined)
      {
        if (holder.removedAt === null) throw new SiteTakenError("address");
        await freeAddress(transaction, holder.id, site.address);
      }
      const given = { address: site.address, language: site.language, siteHasSignIn: site.hasSignIn };
      const agents = sourceAgentsOf(site.agentIds, site.exceptAgentIds, site.teamOnly ?? false);
      if (existing === undefined)
      {
        await transaction.insertInto("source").values({
          id: site.siteId,
          kind: "SITE",
          ...given,
          ...agents,
          nextCheckAt: null,
        }).execute();
        return;
      }
      const comesBack = existing.removedAt !== null;
      if (comesBack) await forgetVersions(transaction, site.siteId);
      // Another origin is another place: what was read at the old one is not said any more.
      if (new URL(existing.address).origin !== new URL(site.address).origin)
      {
        await forgetPages(transaction, site.siteId);
        await forgetRound(transaction, site.siteId);
        await endProblems(transaction, scope, site.siteId);
      }
      await transaction.updateTable("source").set({
        ...given,
        removedAt: null,
        ...(takesOver ? { nextCheckAt: null, lastError: null } : {}),
      }).where("id", "=", site.siteId).execute();
      if (takesOver)
      {
        // Nobody reads the site here any more, so nobody would ever say that they are over.
        await endProblems(transaction, scope, site.siteId);
        await forgetRound(transaction, site.siteId);
      }
      if (comesBack || site.agentIds !== undefined)
      {
        await giveAgents(transaction, scope, site.siteId, agents);
      }
      if (site.teamOnly !== undefined) await giveTeamOnly(transaction, scope, site.siteId, site.teamOnly);
      if (existing.language === site.language) return;
      // A search looks for a passage in the language it was kept with, and the same text read again is not kept again.
      await transaction.updateTable("passage").set({ language: site.language })
        .where(
          "documentId",
          "in",
          transaction.selectFrom("document").select("id").where("sourceId", "=", site.siteId),
        )
        .execute();
    });
  }

  public keepSitePage(
    scope: KnowledgeScope,
    siteId: string,
    page: SitePageToSave,
    guidanceDigest: string | null,
  ): Promise<SavedSitePage>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const site = await holdSite(transaction, scope, siteId);
      const allowed: Pick<VersionToSave, "confirmation"> = site.siteHasSignIn !== true
        ? {}
        : {
          confirmation: guidanceDigest === null
            ? { kind: "WAITS" }
            : { kind: "GUIDANCE", digest: guidanceDigest },
        };
      const address = await addressOfSameText(transaction, siteId, page) ?? page.address;
      const saved = await insertVersion(transaction, { ...page, address, sourceId: siteId, ...allowed });
      await endProblems(transaction, scope, siteId, page.address);
      const version = await transaction.selectFrom("documentVersion").select(["confirmedAt", "refusedAt"])
        .where("id", "=", saved.versionId).executeTakeFirstOrThrow();
      return {
        versionId: saved.versionId,
        state: version.refusedAt !== null ? "REFUSED" : version.confirmedAt === null ? "WAITS" : "ANSWERS",
        changed: saved.changed,
      };
    });
  }

  public async readSite(
    scope: KnowledgeScope,
    siteId: string,
  ): Promise<Pick<SiteToKeep, "address" | "language">>
  {
    return await inScope(this.database, scope, async (transaction) =>
    {
      const { address, language } = await holdSite(transaction, scope, siteId);
      return { address, language };
    });
  }

  public recordSiteProblem(
    scope: KnowledgeScope,
    siteId: string,
    address: string,
    reason: string,
  ): Promise<void>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      await holdSite(transaction, scope, siteId);
      await openProblem(transaction, scope, siteId, address, reason);
    });
  }

  public forgetSitePage(scope: KnowledgeScope, siteId: string, address: string): Promise<boolean>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      await holdSite(transaction, scope, siteId);
      await endProblems(transaction, scope, siteId, address);
      return await forgetPages(transaction, siteId, address) > 0;
    });
  }

  public saveVersion(scope: KnowledgeScope, version: VersionToSave): Promise<SavedVersion>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const held = await transaction.selectFrom("source").select("id")
        .where("platformId", "=", scope.platformId).where("tenantId", "=", scope.tenantId)
        .where("id", "=", version.sourceId).where("removedAt", "is", null).where("siteHasSignIn", "is", null)
        .forUpdate().executeTakeFirst();
      if (held === undefined) throw new SourceNotReadHereError();
      return insertVersion(transaction, version);
    });
  }

  public saveFile(scope: KnowledgeScope, heldUntil: Date, version: VersionToSave): Promise<boolean>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const held = await transaction.selectFrom("source").select("id")
        .where("platformId", "=", scope.platformId).where("tenantId", "=", scope.tenantId)
        .where("id", "=", version.sourceId).where("removedAt", "is", null).where(
          "nextCheckAt",
          "=",
          heldUntil,
        )
        .forUpdate().executeTakeFirst();
      return held !== undefined && (await insertVersion(transaction, version)).changed;
    });
  }

  public addNote(scope: KnowledgeScope, note: NoteToAdd): Promise<string>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      // A correction is part of the source it corrects, so it answers for that source's agents and for no others.
      if (note.replaces !== undefined && note.agentIds !== undefined)
      {
        throw new CorrectionHasItsOwnAgentsError();
      }
      const corrected = note.replaces === undefined
        ? null
        : await assertReplaceable(transaction, scope, note.replaces, null);
      const agents = corrected === null
        ? sourceAgentsOf(note.agentIds)
        : await agentsOfSource(transaction, corrected);
      const address = `note:${randomUUID()}`;
      const sourceId = await insertSource(
        transaction,
        {
          kind: "NOTE",
          address,
          language: note.language,
          ...(note.saidById === undefined ? {} : { saidById: note.saidById }),
        },
        agents,
        note.replaces,
      );
      await insertVersion(transaction, noteVersion(sourceId, address, note.text));
      return sourceId;
    });
  }

  public correctNote(
    scope: KnowledgeScope,
    sourceId: string,
    text: string,
    replaces?: PassageInVersion,
  ): Promise<boolean>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const note = await transaction.selectFrom("source").select("address").where("id", "=", sourceId)
        .where("kind", "=", "NOTE").where("removedAt", "is", null).executeTakeFirst();
      if (note === undefined) return false;
      if (replaces !== undefined)
      {
        const corrected = await assertReplaceable(transaction, scope, replaces, sourceId);
        // The note follows the source it now corrects.
        await transaction.updateTable("source")
          .set({
            replacesKey: replaces.key,
            replacesVersion: replaces.version,
            ...await agentsOfSource(transaction, corrected),
          })
          .where("id", "=", sourceId).execute();
      }
      await insertVersion(transaction, noteVersion(sourceId, note.address, text));
      return true;
    });
  }

  public listSources(scope: KnowledgeScope): Promise<readonly SourceSummary[]>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const rows = await transaction.selectFrom("source").selectAll("source").select((select) =>
        // Only a file has an original, and it has one document.
        select.selectFrom("document").innerJoin(
          "documentVersion",
          "documentVersion.documentId",
          "document.id",
        )
          .innerJoin("documentOriginal", "documentOriginal.versionId", "documentVersion.id")
          .select("documentOriginal.contentType").whereRef("document.sourceId", "=", "source.id")
          .where("source.kind", "=", "FILE")
          .where("document.removedAt", "is", null).where("documentVersion.closedAt", "is", null).limit(1)
          .as("contentType")
      ).select((select) =>
        select.exists(
          select.selectFrom("document").innerJoin(
            "documentVersion",
            "documentVersion.documentId",
            "document.id",
          )
            .select("document.id").whereRef("document.sourceId", "=", "source.id")
            .where("document.removedAt", "is", null).where("documentVersion.closedAt", "is", null),
        ).as("hasText")
      ).select((select) =>
        select.exists(
          select.selectFrom("document").innerJoin(
            "documentVersion",
            "documentVersion.documentId",
            "document.id",
          )
            .innerJoin("passage", "passage.versionId", "documentVersion.id")
            .select("passage.id").whereRef("document.sourceId", "=", "source.id")
            .where("document.removedAt", "is", null).where("documentVersion.closedAt", "is", null)
            .where("passage.scanned", "=", true),
        ).as("scanned")
      ).where("ownerId", "is", null).orderBy("createdAt").orderBy("id").execute();
      const rounds = await sql<RoundCountRow>`
        SELECT source_id, count(read_at) AS read, count(*) AS found FROM site_address
        WHERE group_key <> ${siteFileGroup} GROUP BY source_id`
        .execute(transaction);
      const roundOf = new Map(rounds.rows.map((round) => [round.sourceId, round]));
      const left = await sql<LeftOutRow>`
        SELECT source_id, address, reason FROM source_problem
        WHERE resolved_at IS NULL AND (reason LIKE 'Stopped following %' OR reason LIKE 'Addresses past %' OR reason LIKE 'Files past %')
        ORDER BY created_at, address`.execute(transaction);
      const notes = await sql<NoteRow>`
        SELECT s.id AS source_id, p.text, s.replaces_key, s.replaces_version, ${replacedState} AS replaced_state
        FROM source s
        JOIN document d ON d.source_id = s.id AND d.removed_at IS NULL
        JOIN document_version v ON v.document_id = d.id AND v.closed_at IS NULL
        JOIN passage p ON p.version_id = v.id
        WHERE s.platform_id = ${scope.platformId} AND s.tenant_id = ${scope.tenantId}
          AND s.kind = 'NOTE' AND s.removed_at IS NULL`.execute(transaction);
      const noteOf = new Map(notes.rows.map((note) => [note.sourceId, note]));
      return rows.map((row): SourceSummary => ({
        id: row.id,
        kind: sourceKindOf(row.kind),
        address: row.address,
        language: sourceLanguageOf(row.language),
        contentType: row.contentType,
        createdAt: new Date(row.createdAt).toISOString(),
        checkIntervalSeconds: row.checkIntervalSeconds,
        nextCheckAt: row.nextCheckAt === null ? null : new Date(row.nextCheckAt).toISOString(),
        lastCheckedAt: row.lastCheckedAt === null ? null : new Date(row.lastCheckedAt).toISOString(),
        lastError: row.lastError,
        removed: row.removedAt !== null,
        waits: row.uploadLink !== null && row.removedAt === null,
        hasText: Boolean(row.hasText) && row.removedAt === null,
        scanned: Boolean(row.scanned) && row.removedAt === null,
        ...noteFieldsOf(noteOf.get(row.id)),
        agentIds: row.agentIds,
        exceptAgentIds: row.exceptAgentIds,
        teamOnly: row.teamOnly,
        round: roundFieldOf(roundOf.get(row.id), row.removedAt !== null),
        leftOut: row.removedAt === null ? leftOutOf(left.rows, row.id) : [],
      }));
    });
  }

  public setSourceAgents(
    scope: KnowledgeScope,
    sourceId: string,
    agentIds: readonly string[] | null,
    exceptAgentIds: readonly string[] = [],
    teamOnly?: boolean,
  ): Promise<boolean>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const source = await transaction.selectFrom("source").select("kind")
        .where("id", "=", sourceId).where("removedAt", "is", null).forUpdate().executeTakeFirst();
      if (source === undefined) return false;
      if (agentIds?.length === 0 && source.kind !== "SITE") throw new SourceNeedsAgentsError();
      await giveAgents(transaction, scope, sourceId, sourceAgentsOf(agentIds, exceptAgentIds));
      if (teamOnly !== undefined) await giveTeamOnly(transaction, scope, sourceId, teamOnly);
      return true;
    });
  }

  public setCheckInterval(scope: KnowledgeScope, sourceId: string, seconds: number): Promise<boolean>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const result = await transaction.updateTable("source").set({ checkIntervalSeconds: seconds })
        .where("id", "=", sourceId).where("removedAt", "is", null).executeTakeFirst();
      return result.numUpdatedRows > 0n;
    });
  }

  public checkNow(scope: KnowledgeScope, sourceId: string): Promise<boolean>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      // A file the person sent and that was read has no address to read again: it has no next check.
      const result = await transaction.updateTable("source").set({ nextCheckAt: sql`now()` })
        .where("id", "=", sourceId).where("removedAt", "is", null).where("nextCheckAt", "is not", null)
        .executeTakeFirst();
      return result.numUpdatedRows > 0n;
    });
  }

  public removeSource(scope: KnowledgeScope, sourceId: string): Promise<boolean>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const result = await transaction.updateTable("source").set({ removedAt: sql`now()` })
        .where("id", "=", sourceId).where("removedAt", "is", null).executeTakeFirst();
      // A site that is gone is not read again: its round would only be waiting for nobody.
      await forgetRound(transaction, sourceId);
      return result.numUpdatedRows > 0n;
    });
  }

  public eraseSource(scope: KnowledgeScope, sourceId: string, keepCorrections = false): Promise<void>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      // Each statement names the tenant itself, as eraseTenant does, and everything below a source goes with it.
      if (keepCorrections)
      {
        await sql`DELETE FROM source
          WHERE platform_id = ${scope.platformId} AND tenant_id = ${scope.tenantId}
            AND id = ${sourceId} AND kind <> 'NOTE'`.execute(transaction);
        return;
      }
      await sql`
        ${withCorrections(scope, sourceId)}
        DELETE FROM source
        WHERE platform_id = ${scope.platformId} AND tenant_id = ${scope.tenantId}
          AND id IN (SELECT id FROM corrected)`.execute(transaction);
    });
  }

  public listProblems(scope: KnowledgeScope): Promise<readonly SourceProblemSummary[]>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      // Through the source, which hides what a person or a group keeps: the address alone would tell of it.
      const rows = await transaction.selectFrom("sourceProblem")
        .innerJoin(
          "source",
          (join) => join.onRef("source.id", "=", "sourceProblem.sourceId").on("source.ownerId", "is", null),
        )
        .selectAll("sourceProblem").where("sourceProblem.resolvedAt", "is", null)
        .orderBy("sourceProblem.createdAt", "desc").limit(200).execute();
      return rows.map((row): SourceProblemSummary => ({
        id: row.id,
        sourceId: row.sourceId,
        address: row.address,
        reason: row.reason,
        createdAt: new Date(row.createdAt).toISOString(),
      }));
    });
  }

  public listWaiting(scope: KnowledgeScope, sourceId: string): Promise<readonly WaitingVersion[]>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const { rows } = await sql<WaitingRow>`
        SELECT v.id AS version_id, d.address, d.title, v.fetched_at,
          (SELECT string_agg(p.text, E'\\n' ORDER BY p.ordinal) FROM passage p WHERE p.version_id = v.id) AS text,
          (SELECT string_agg(p.text, E'\\n' ORDER BY p.ordinal) FROM passage p
            JOIN document_version answering ON answering.id = p.version_id AND answering.closed_at IS NULL
            WHERE answering.document_id = d.id) AS confirmed_text
        FROM document_version v
        JOIN document d ON d.id = v.document_id AND d.removed_at IS NULL
        JOIN source s ON s.id = d.source_id AND s.removed_at IS NULL
        WHERE v.platform_id = ${scope.platformId} AND v.tenant_id = ${scope.tenantId} AND s.id = ${sourceId}
          AND v.confirmed_at IS NULL AND v.refused_at IS NULL
        ORDER BY v.fetched_at, v.id`.execute(transaction);
      return rows.map((row): WaitingVersion => ({
        versionId: row.versionId,
        address: row.address,
        title: row.title,
        text: row.text ?? "",
        readAt: new Date(row.fetchedAt).toISOString(),
        confirmedText: row.confirmedText,
      }));
    });
  }

  public decideVersions(
    scope: KnowledgeScope,
    versionIds: readonly string[],
    decision: PageDecision,
    personId: string,
  ): Promise<readonly DecidedVersion[]>
  {
    if (versionIds.length === 0) return Promise.resolve([]);
    return inScope(this.database, scope, async (transaction) =>
    {
      // A reading that is being saved holds its document, so the versions are read once the documents are held.
      const documents = await transaction.selectFrom("document")
        .innerJoin("source", "source.id", "document.sourceId")
        .innerJoin("documentVersion", "documentVersion.documentId", "document.id").select("document.id")
        .where("document.platformId", "=", scope.platformId).where("document.tenantId", "=", scope.tenantId)
        .where("documentVersion.id", "in", versionIds)
        .where("document.removedAt", "is", null).where("source.removedAt", "is", null)
        .orderBy("document.id").forUpdate("document").execute();
      const versions = documents.length === 0 ? [] : await transaction.selectFrom("documentVersion")
        .select(["id", "documentId", "closedAt", "confirmedAt", "refusedAt"])
        .where("documentId", "in", documents.map(({ id }) => id)).where("id", "in", versionIds).execute();
      const waiting = versions.filter(({ confirmedAt, refusedAt }) =>
        confirmedAt === null && refusedAt === null
      );
      if (waiting.length > 0 && decision === "CONFIRMED")
      {
        await transaction.updateTable("documentVersion").set({ closedAt: sql`now()` })
          .where("documentId", "in", waiting.map(({ documentId }) => documentId)).where(
            "closedAt",
            "is",
            null,
          )
          .execute();
      }
      if (waiting.length > 0)
      {
        await transaction.updateTable("documentVersion")
          .set(
            decision === "CONFIRMED"
              ? { closedAt: null, confirmedAt: sql`now()`, confirmedBy: personId }
              : { refusedAt: sql`now()`, refusedBy: personId },
          )
          .where("id", "in", waiting.map(({ id }) => id)).execute();
      }
      if (decision === "CONFIRMED")
      {
        for (const { id } of waiting) await moveCorrections(transaction, id);
      }
      // An answer that was lost makes the platform ask again: what is as the person decided is not superseded.
      const decided = new Set([
        ...waiting,
        ...versions.filter((version) =>
          decision === "CONFIRMED"
            ? version.confirmedAt !== null && version.closedAt === null
            : version.refusedAt !== null
        ),
      ].map(({ id }) => id));
      return versionIds.map((versionId) => ({ versionId, superseded: !decided.has(versionId) }));
    });
  }

  public listUnanswered(scope: KnowledgeScope, limit: number): Promise<readonly UnansweredQuestionSummary[]>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const rows = await transaction.selectFrom("unansweredQuestion").selectAll().orderBy("createdAt", "desc")
        .limit(limit).execute();
      return rows.map((row): UnansweredQuestionSummary => ({
        id: row.id,
        question: row.question,
        sourceHint: row.sourceHint,
        kind: unansweredKindOf(row.kind),
        disagreeing: disagreeingOf(row),
        createdAt: new Date(row.createdAt).toISOString(),
      }));
    });
  }

  public recordUnanswered(scope: KnowledgeScope, entry: UnansweredToRecord): Promise<void>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const [first, second] = entry.disagreeing ?? [];
      if ((entry.kind === "DISAGREEMENT") !== (first !== undefined && second !== undefined))
      {
        throw new Error("A disagreement names its two passages, and nothing else does");
      }
      if (await anyKept(transaction, [first, second])) return;
      await transaction.insertInto("unansweredQuestion").values({
        question: entry.question,
        sourceHint: entry.sourceHint ?? null,
        askedById: entry.askedById ?? null,
        messageId: entry.messageId ?? null,
        kind: entry.kind,
        passageFirstKey: first?.key ?? null,
        passageFirstVersion: first?.version ?? null,
        passageSecondKey: second?.key ?? null,
        passageSecondVersion: second?.version ?? null,
      }).onConflict((conflict) =>
        conflict.columns(["platformId", "tenantId", "messageId"]).where("messageId", "is not", null)
          .doNothing()
      ).execute();
    });
  }

  public recordUse(scope: KnowledgeScope, turnRef: string, passages: readonly UsedPassage[]): Promise<number>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      let recorded = 0;
      for (const passage of passages)
      {
        const parsed = parsePassageKey(passage.key);
        if (parsed === null) continue;
        const version = await transaction.selectFrom("documentVersion").innerJoin(
          "passage",
          "passage.versionId",
          "documentVersion.id",
        )
          .innerJoin("document", "document.id", "documentVersion.documentId")
          .innerJoin(
            "source",
            (join) => join.onRef("source.id", "=", "document.sourceId").on("source.ownerId", "is", null),
          )
          .select("documentVersion.id").where("documentVersion.documentId", "=", parsed.documentId)
          .where("documentVersion.confirmedAt", "is not", null)
          .where("documentVersion.number", "=", passage.version).where("passage.path", "=", parsed.path)
          .executeTakeFirst();
        if (version === undefined) continue;
        await transaction.insertInto("answerUse").values({
          turnRef,
          documentId: parsed.documentId,
          path: parsed.path,
          versionId: version.id,
        }).onConflict((conflict) => conflict.doNothing()).execute();
        recorded += 1;
      }
      return recorded;
    });
  }

  public erasePerson(scope: KnowledgeScope, personId: string): Promise<number>
  {
    const owners = ownerOf(personId);
    return inScope(this.database, { ...scope, owners }, async (transaction) =>
    {
      const kept = await eraseKept(transaction, scope, owners);
      // A note is a fact of the business: it stays and answers, and only who said it is taken away. The name is on
      // the source alone, so the old versions of the note lose it with it.
      const notes = await transaction.updateTable("source")
        .set({ saidById: null })
        .where("platformId", "=", scope.platformId)
        .where("tenantId", "=", scope.tenantId)
        .where("saidById", "=", personId)
        .executeTakeFirst();
      const questions = await transaction.deleteFrom("unansweredQuestion")
        .where("platformId", "=", scope.platformId)
        .where("tenantId", "=", scope.tenantId)
        .where("askedById", "=", personId)
        .executeTakeFirst();
      const confirmations = await transaction.updateTable("documentVersion")
        .set({ confirmedBy: null })
        .where("platformId", "=", scope.platformId)
        .where("tenantId", "=", scope.tenantId)
        .where("confirmedBy", "=", personId)
        .executeTakeFirst();
      const refusals = await transaction.updateTable("documentVersion")
        .set({ refusedBy: null })
        .where("platformId", "=", scope.platformId)
        .where("tenantId", "=", scope.tenantId)
        .where("refusedBy", "=", personId)
        .executeTakeFirst();
      return Number(
        kept + notes.numUpdatedRows + questions.numDeletedRows + confirmations.numUpdatedRows
          + refusals.numUpdatedRows,
      );
    });
  }

  public eraseGroup(scope: KnowledgeScope, groupId: string): Promise<number>
  {
    const owners = ownerOf(groupId);
    return inScope(
      this.database,
      { ...scope, owners },
      async (transaction) => Number(await eraseKept(transaction, scope, owners)),
    );
  }

  public keep(scope: KnowledgeScope, thing: ThingToKeep): Promise<KeepResult>
  {
    const { address, agentId, kind, language, most, ownerId, uploadLink } = thing;
    return inScope(this.database, scope, async (transaction) =>
    {
      // One at a time for each owner, so that two at once never pass the limit.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${ownerId}, 0))`.execute(transaction);
      const held = await transaction.selectFrom("source").select(["id", "kind", "address"])
        .where("platformId", "=", scope.platformId).where("tenantId", "=", scope.tenantId)
        .where("ownerId", "=", ownerId).execute();
      const there = held.find((one) => one.kind === kind && one.address === address);
      if (there !== undefined) return { status: "THERE", sourceId: there.id };
      if (held.length >= most) return { status: "FULL" };
      const { sourceId } = await addOrRestore(transaction, scope, {
        kind,
        address,
        language,
        ownerId,
        agentIds: [agentId],
        ...(uploadLink === undefined ? {} : { uploadLink }),
      });
      return { status: "KEPT", sourceId };
    });
  }

  public listKept(scope: KnowledgeScope, ownerId: string): Promise<readonly KeptThing[]>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const { rows } = await sql<KeptRow>`
        SELECT s.id, s.kind, s.address, s.created_at, s.next_check_at, s.last_error, said.title,
          said.id IS NOT NULL AS answers
        FROM source s
        LEFT JOIN LATERAL (
          SELECT d.id, d.title FROM document d
          JOIN document_version v ON v.document_id = d.id AND v.closed_at IS NULL
          WHERE d.source_id = s.id AND d.removed_at IS NULL
          ORDER BY d.address = s.address DESC LIMIT 1
        ) said ON true
        WHERE s.platform_id = ${scope.platformId} AND s.tenant_id = ${scope.tenantId} AND s.owner_id = ${ownerId}
        ORDER BY s.created_at, s.id`.execute(transaction);
      return rows.map((row): KeptThing => ({
        id: row.id,
        kind: row.kind === "FILE" ? "FILE" : "SITE",
        address: row.address,
        title: row.title,
        keptAt: new Date(row.createdAt).toISOString(),
        state: row.answers ? "ANSWERS" : row.nextCheckAt === null ? "NOT_READ" : "READING",
        reason: row.answers ? null : row.lastError,
      }));
    });
  }

  public listKeptUnread(scope: KnowledgeScope, limit: number): Promise<readonly KeptUnread[]>
  {
    const { owners } = scope;
    if (owners === undefined || owners === "EVERY" || owners.length === 0) return Promise.resolve([]);
    return inScope(this.database, scope, async (transaction) =>
    {
      const { rows } = await sql<KeptUnreadRow>`
        SELECT s.address, s.next_check_at, s.last_error
        FROM source s
        WHERE s.platform_id = ${scope.platformId} AND s.tenant_id = ${scope.tenantId}
          AND s.owner_id = ANY(${[...owners]}::uuid[]) AND s.removed_at IS NULL AND ${answersFor(scope)}
          AND NOT EXISTS (
            SELECT FROM document d
            JOIN document_version v ON v.document_id = d.id AND v.closed_at IS NULL
            WHERE d.source_id = s.id AND d.removed_at IS NULL
          )
        ORDER BY s.created_at DESC, s.id DESC
        LIMIT ${limit}`.execute(transaction);
      return rows.map(({ address, lastError, nextCheckAt }): KeptUnread => ({
        name: address,
        state: nextCheckAt === null ? "NOT_READ" : "READING",
        reason: lastError,
      }));
    });
  }

  public forgetKept(scope: KnowledgeScope, ownerId: string, sourceId: string): Promise<boolean>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const forgotten = await transaction.deleteFrom("source")
        .where("platformId", "=", scope.platformId).where("tenantId", "=", scope.tenantId)
        .where("ownerId", "=", ownerId).where("id", "=", sourceId).executeTakeFirst();
      return forgotten.numDeletedRows > 0n;
    });
  }

  public async scopesDue(at: Date): Promise<readonly KnowledgeScope[]>
  {
    const { rows } = await sql<
      KnowledgeScope
    >`SELECT platform_id AS "platformId", tenant_id AS "tenantId"
      FROM knowledge_scopes_due(${at.toISOString()}::timestamptz)`.execute(this.database);
    return rows.map((scope) => ({ ...scope, owners: "EVERY" }));
  }

  public async firstLoadDue(at: Date, limit: number): Promise<readonly FirstLoadSource[]>
  {
    const { rows } = await sql<FirstLoadRow>`
      SELECT platform_id, tenant_id, source_id, kind
      FROM knowledge_first_load_due(${at.toISOString()}::timestamptz, ${limit})`.execute(this.database);
    return rows.map((row): FirstLoadSource => ({
      scope: { platformId: row.platformId, tenantId: row.tenantId, owners: "EVERY" },
      sourceId: row.sourceId,
      kind: row.kind === "FILE" ? "FILE" : "SITE",
    }));
  }

  public claimFirstLoad(
    scope: KnowledgeScope,
    sourceId: string,
    at: Date,
    leaseSeconds: number,
  ): Promise<ClaimedSource | null>
  {
    const heldUntil = leaseEnd(at, leaseSeconds);
    return inScope(this.database, scope, async (transaction) =>
    {
      const { rows } = await sql<ClaimedRow>`
        WITH due AS (
          SELECT id FROM source
          WHERE platform_id = ${scope.platformId} AND tenant_id = ${scope.tenantId} AND id = ${sourceId}
            AND kind IN ('SITE', 'FILE') AND removed_at IS NULL AND last_checked_at IS NULL
            AND next_check_at <= ${at.toISOString()}::timestamptz
          FOR UPDATE SKIP LOCKED
        )
        UPDATE source SET next_check_at = ${heldUntil.toISOString()}::timestamptz
        FROM due WHERE source.id = due.id
        RETURNING source.id, source.kind, source.address, source.language, source.check_interval_seconds,
          source.needs_browser, source.upload_link,
          CASE WHEN source.owner_id IS NOT NULL THEN source.created_at END AS kept_at`.execute(transaction);
      const row = rows[0];
      if (row === undefined) return null;
      return claimedOf(row, heldUntil);
    });
  }

  public claimDue(
    scope: KnowledgeScope,
    at: Date,
    limit: number,
    leaseSeconds: number,
    kind: "SITE" | "FILE" = "SITE",
  ): Promise<readonly ClaimedSource[]>
  {
    const heldUntil = leaseEnd(at, leaseSeconds);
    return inScope(this.database, scope, async (transaction) =>
    {
      const { rows } = await sql<ClaimedRow>`
        WITH due AS (
          SELECT id FROM source
          WHERE platform_id = ${scope.platformId} AND tenant_id = ${scope.tenantId}
            AND kind = ${kind} AND removed_at IS NULL AND next_check_at <= ${at.toISOString()}::timestamptz
          ORDER BY next_check_at, id
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )
        UPDATE source SET next_check_at = ${heldUntil.toISOString()}::timestamptz
        FROM due WHERE source.id = due.id
        RETURNING source.id, source.kind, source.address, source.language, source.check_interval_seconds,
          source.needs_browser, source.upload_link,
          CASE WHEN source.owner_id IS NOT NULL THEN source.created_at END AS kept_at`
        .execute(
          transaction,
        );
      return rows.map((row) => claimedOf(row, heldUntil));
    });
  }

  public recordProblem(
    scope: KnowledgeScope,
    sourceId: string,
    address: string,
    reason: string,
  ): Promise<void>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      // A site that the platform reads is not of the check that says this any more.
      const ofPlatform = await transaction.selectFrom("source").select("id")
        .where("platformId", "=", scope.platformId).where("tenantId", "=", scope.tenantId)
        .where("id", "=", sourceId).where("siteHasSignIn", "is not", null).executeTakeFirst();
      if (ofPlatform === undefined) await openProblem(transaction, scope, sourceId, address, reason);
    });
  }

  public resolveProblem(scope: KnowledgeScope, sourceId: string, address: string): Promise<void>
  {
    return inScope(this.database, scope, (transaction) => endProblems(transaction, scope, sourceId, address));
  }

  public openOriginalHash(scope: KnowledgeScope, sourceId: string, address: string): Promise<string | null>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const { rows } = await sql<OriginalHashRow>`
        SELECT encode(sha256(o.content), 'hex') AS hash
        FROM document d
        JOIN document_version v ON v.document_id = d.id AND v.closed_at IS NULL
        JOIN document_original o ON o.version_id = v.id
        WHERE d.platform_id = ${scope.platformId} AND d.tenant_id = ${scope.tenantId}
          AND d.source_id = ${sourceId} AND d.address = ${address} AND d.removed_at IS NULL`.execute(
        transaction,
      );
      return rows[0]?.hash ?? null;
    });
  }

  public readOriginal(scope: KnowledgeScope, document: string): Promise<Original | null>
  {
    const documentId = parseDocumentKey(document);
    if (documentId === null) return Promise.resolve(null);
    return inScope(this.database, scope, async (transaction) =>
    {
      // A source limited to other agents answers as one that is not there, as a read of its document does.
      const { rows } = await sql<OriginalRow>`
        SELECT o.content_type AS "contentType", o.content, d.address, d.title
        FROM document d
        JOIN source s ON s.id = d.source_id AND s.removed_at IS NULL
        JOIN document_version v ON v.document_id = d.id AND v.closed_at IS NULL
        JOIN document_original o ON o.version_id = v.id
        WHERE d.platform_id = ${scope.platformId} AND d.tenant_id = ${scope.tenantId}
          AND d.id = ${documentId} AND d.removed_at IS NULL AND ${answersFor(scope)}`.execute(transaction);
      const [row] = rows;
      if (row === undefined) return null;
      const name = fileNameOf(row.address, row.title);
      return {
        contentType: row.contentType,
        content: row.content,
        ...(name === null ? {} : { name }),
      };
    });
  }

  public removeUnseen(
    scope: KnowledgeScope,
    sourceId: string,
    seen: readonly string[],
    keep: string,
  ): Promise<number>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      // A site that becomes the platform's waits for this, or is one already: its pages are not of this check any more.
      await transaction.selectFrom("source").select("id").where("id", "=", sourceId).forUpdate().execute();
      // A document holds no tenant, so the source it belongs to is asked for in this tenant's name.
      const gone = await transaction.updateTable("document").set({ removedAt: sql`now()` })
        .where("sourceId", "=", sourceId).where("removedAt", "is", null)
        .where(sql<boolean>`EXISTS (SELECT 1 FROM source WHERE source.id = document.source_id
          AND source.platform_id = ${scope.platformId} AND source.tenant_id = ${scope.tenantId}
          AND source.site_has_sign_in IS NULL)`)
        .where("address", "<>", keep)
        .where("address", "not in", seen.length === 0 ? [keep] : seen)
        .executeTakeFirst();
      return Number(gone.numUpdatedRows);
    });
  }

  public beginRound(scope: KnowledgeScope, sourceId: string, start: RoundAddress): Promise<boolean>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const started = await sql<CountRow>`
        INSERT INTO site_address (source_id, address, group_key, depth)
        SELECT ${sourceId}::uuid, ${start.address}, ${start.groupKey}, ${start.depth}
        WHERE NOT EXISTS (SELECT 1 FROM site_address WHERE source_id = ${sourceId}::uuid)
        RETURNING 1 AS count`.execute(transaction);
      return started.rows.length > 0;
    });
  }

  public nextFile(scope: KnowledgeScope, sourceId: string): Promise<string | null>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const next = await sql<AddressRow>`
        SELECT address FROM site_address
        WHERE source_id = ${sourceId}::uuid AND group_key = ${siteFileGroup} AND read_at IS NULL
        ORDER BY found_seq LIMIT 1`.execute(transaction);
      return next.rows[0]?.address ?? null;
    });
  }

  public skipFiles(scope: KnowledgeScope, sourceId: string, max: number): Promise<number>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const skipped = await sql<CountRow>`
        WITH done AS (
          SELECT count(*) AS read FROM site_address
          WHERE source_id = ${sourceId}::uuid AND group_key = ${siteFileGroup} AND read_at IS NOT NULL
        ), left_out AS (
          UPDATE site_address SET read_at = now(), seen = true
          WHERE source_id = ${sourceId}::uuid AND group_key = ${siteFileGroup} AND read_at IS NULL
            AND (SELECT read FROM done) >= ${max}
          RETURNING 1
        )
        SELECT count(*) AS count FROM left_out`.execute(transaction);
      return Number(skipped.rows[0]?.count ?? 0);
    });
  }

  public nextAddress(scope: KnowledgeScope, sourceId: string, idlePages: number): Promise<RoundAddress | null>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const next = await sql<RoundAddressRow>`
        WITH idle AS (
          SELECT group_key FROM (
            SELECT group_key, brought_new,
              row_number() OVER (PARTITION BY group_key ORDER BY read_at DESC, found_seq DESC) AS recent
            FROM site_address
            WHERE source_id = ${sourceId}::uuid AND read_at IS NOT NULL AND brought_new IS NOT NULL
          ) AS last_read
          WHERE recent <= ${idlePages}
          GROUP BY group_key
          HAVING count(*) = ${idlePages} AND NOT bool_or(brought_new)
        )
        SELECT address, group_key, depth FROM (
          SELECT address, group_key, depth, found_seq, read_at,
            row_number() OVER (PARTITION BY group_key ORDER BY depth, found_seq) AS turn
          FROM site_address
          WHERE source_id = ${sourceId}::uuid AND group_key <> ${siteFileGroup}
            AND group_key NOT IN (SELECT group_key FROM idle)
        ) AS ordered
        WHERE read_at IS NULL
        ORDER BY turn, depth, found_seq
        LIMIT 1`.execute(transaction);
      const [row] = next.rows;
      return row === undefined ? null : { address: row.address, groupKey: row.groupKey, depth: row.depth };
    });
  }

  public queueAddresses(
    scope: KnowledgeScope,
    sourceId: string,
    found: readonly RoundAddress[],
    roundMax: number,
  ): Promise<number>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const unique = [...new Map(found.map((one) => [one.address, one])).values()];
      if (unique.length === 0) return 0;
      const there = await transaction.selectFrom("siteAddress").select("address").where(
        "sourceId",
        "=",
        sourceId,
      )
        .where("address", "in", unique.map(({ address }) => address)).execute();
      const known = new Set(there.map(({ address }) => address));
      const fresh = unique.filter(({ address }) => !known.has(address));
      if (fresh.length === 0) return 0;
      const held = await transaction.selectFrom("siteAddress").select((select) =>
        select.fn.countAll<string>().as("held")
      )
        .where("sourceId", "=", sourceId).executeTakeFirstOrThrow();
      const room = Math.max(0, roundMax - Number(held.held));
      const kept = fresh.slice(0, room);
      if (kept.length > 0)
      {
        await transaction.insertInto("siteAddress").values(
          kept.map((one) => ({ sourceId, address: one.address, groupKey: one.groupKey, depth: one.depth })),
        ).onConflict((conflict) => conflict.columns(["sourceId", "address"]).doNothing()).execute();
      }
      return fresh.length - kept.length;
    });
  }

  public readInRound(scope: KnowledgeScope, sourceId: string, address: string): Promise<boolean>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const row = await transaction.selectFrom("siteAddress").select("address").where(
        "sourceId",
        "=",
        sourceId,
      )
        .where("address", "=", address).where("readAt", "is not", null).executeTakeFirst();
      return row !== undefined;
    });
  }

  public markRead(
    scope: KnowledgeScope,
    sourceId: string,
    address: string,
    seen: boolean,
    broughtNew: boolean | null,
  ): Promise<void>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      await transaction.updateTable("siteAddress").set({ readAt: sql`now()`, seen, broughtNew })
        .where("sourceId", "=", sourceId).where("address", "=", address).execute();
    });
  }

  public markReached(
    scope: KnowledgeScope,
    sourceId: string,
    address: string,
    groupKey: string,
    depth: number,
  ): Promise<void>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      await sql`
        INSERT INTO site_address (source_id, address, group_key, depth, read_at, seen)
        VALUES (${sourceId}::uuid, ${address}, ${groupKey}, ${depth}, now(), true)
        ON CONFLICT (source_id, address) DO UPDATE SET read_at = coalesce(site_address.read_at, now()), seen = true`
        .execute(transaction);
    });
  }

  public groupIdle(
    scope: KnowledgeScope,
    sourceId: string,
    groupKey: string,
    idlePages: number,
  ): Promise<boolean>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const run = await sql<IdleRow>`
        SELECT count(*) = ${idlePages} AND NOT coalesce(bool_or(brought_new), false) AS idle FROM (
          SELECT brought_new FROM site_address
          WHERE source_id = ${sourceId}::uuid AND group_key = ${groupKey} AND read_at IS NOT NULL AND brought_new IS NOT NULL
          ORDER BY read_at DESC, found_seq DESC LIMIT ${idlePages}
        ) AS last_read`.execute(transaction);
      return run.rows[0]?.idle === true;
    });
  }

  public newText(scope: KnowledgeScope, sourceId: string, address: string): Promise<number>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      // What a passage says is its text without its own heading line, which names the page more than it says anything:
      // an empty month of a calendar is its name and "no events", and its name is never new text.
      const said = await sql<CharactersRow>`
        WITH body AS (
          SELECT p.document_id, p.text,
            CASE WHEN p.heading IS NOT NULL AND starts_with(p.text, p.heading || E'\n')
              THEN substr(p.text, length(p.heading) + 2) ELSE p.text END AS said
          FROM passage p
          JOIN document_version v ON v.id = p.version_id AND v.closed_at IS NULL
          JOIN document d ON d.id = p.document_id AND d.source_id = ${sourceId}::uuid AND d.removed_at IS NULL
        )
        SELECT coalesce(sum(length(mine.said)), 0) AS characters
        FROM body mine
        JOIN document d ON d.id = mine.document_id AND d.address = ${address}
        WHERE NOT EXISTS (SELECT 1 FROM body other WHERE other.document_id <> mine.document_id AND other.said = mine.said)`
        .execute(transaction);
      return Number(said.rows[0]?.characters ?? 0);
    });
  }

  public twinOf(
    scope: KnowledgeScope,
    sourceId: string,
    textHash: string,
    address: string,
  ): Promise<string | null>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const twin = await sql<AddressRow>`
        SELECT d.address FROM document d
        JOIN document_version v ON v.document_id = d.id AND v.closed_at IS NULL
        JOIN site_address round ON round.source_id = d.source_id AND round.address = d.address
          AND round.read_at IS NOT NULL AND round.seen
        WHERE d.source_id = ${sourceId}::uuid AND d.removed_at IS NULL AND d.address <> ${address}
          AND v.text_hash = ${textHash}
        LIMIT 1`.execute(transaction);
      return twin.rows[0]?.address ?? null;
    });
  }

  public seenInRound(scope: KnowledgeScope, sourceId: string): Promise<readonly string[]>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const rows = await transaction.selectFrom("siteAddress").select("address").where(
        "sourceId",
        "=",
        sourceId,
      )
        .where("seen", "=", true).execute();
      return rows.map(({ address }) => address);
    });
  }

  public endRound(scope: KnowledgeScope, sourceId: string): Promise<void>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      await forgetRound(transaction, sourceId);
    });
  }

  public markNeedsBrowser(scope: KnowledgeScope, sourceId: string): Promise<void>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      await transaction.updateTable("source").set({ needsBrowser: true })
        .where("platformId", "=", scope.platformId).where("tenantId", "=", scope.tenantId)
        .where("id", "=", sourceId).execute();
    });
  }

  public finishCheck(scope: KnowledgeScope, sourceId: string, end: CheckEnd): Promise<void>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      await transaction.updateTable("source").set({
        lastCheckedAt: end.at.toISOString(),
        lastError: end.error,
        nextCheckAt: end.dueInSeconds === null
          ? null
          : new Date(end.at.getTime() + end.dueInSeconds * 1000).toISOString(),
        ...(end.clearUploadLink === true ? { uploadLink: null } : {}),
      }).where("platformId", "=", scope.platformId).where("tenantId", "=", scope.tenantId)
        .where("id", "=", sourceId).where("nextCheckAt", "=", end.heldUntil).execute();
    });
  }

  public eraseAgent(scope: KnowledgeScope, agentId: string): Promise<number>
  {
    return inScope(this.database, { ...scope, owners: "EVERY" }, async (transaction) =>
    {
      // A list that holds the agent alone has nothing left after it: that source goes, with everything below it, because
      // what nobody can read is removed. A site that the platform keeps, and the notes that correct it, are the exception:
      // the Runtime decides whether such a site lives, so its list may become empty, turned off for every agent, and it
      // comes back with nothing read again. Any other list that names the agent only loses it, so it never becomes null,
      // which would mean every agent. Each statement names the tenant itself, as eraseTenant does.
      const erased = await sql`
        ${keptByPlatform(scope)}
        DELETE FROM source
        WHERE platform_id = ${scope.platformId} AND tenant_id = ${scope.tenantId}
          AND agent_ids IS NOT NULL AND ${agentId}::text = ANY(agent_ids)
          AND cardinality(array_remove(agent_ids, ${agentId}::text)) = 0
          AND id NOT IN (SELECT id FROM kept)`.execute(transaction);
      const shared = await sql`
        ${keptByPlatform(scope)}
        UPDATE source SET agent_ids = array_remove(agent_ids, ${agentId}::text)
        WHERE platform_id = ${scope.platformId} AND tenant_id = ${scope.tenantId}
          AND agent_ids IS NOT NULL AND ${agentId}::text = ANY(agent_ids)
          AND (cardinality(array_remove(agent_ids, ${agentId}::text)) >= 1 OR id IN (SELECT id FROM kept))`
        .execute(transaction);
      // A source for everybody but some agents only forgets the erased one among the exceptions: it stays for the rest.
      const excepted = await sql`
        UPDATE source SET except_agent_ids = array_remove(except_agent_ids, ${agentId}::text)
        WHERE platform_id = ${scope.platformId} AND tenant_id = ${scope.tenantId}
          AND ${agentId}::text = ANY(except_agent_ids)`.execute(transaction);
      return Number(erased.numAffectedRows ?? 0n) + Number(shared.numAffectedRows ?? 0n)
        + Number(excepted.numAffectedRows ?? 0n);
    });
  }

  public eraseTenant(scope: KnowledgeScope): Promise<number>
  {
    return inScope(this.database, { ...scope, owners: "EVERY" }, async (transaction) =>
    {
      // The rows below a source go with it; the two lists are not below one. Each delete names the tenant itself, so
      // a connection that row level security does not bind, as the owner's, still erases this tenant only.
      const sources = await transaction.deleteFrom("source")
        .where("platformId", "=", scope.platformId)
        .where("tenantId", "=", scope.tenantId)
        .executeTakeFirst();
      const questions = await transaction.deleteFrom("unansweredQuestion")
        .where("platformId", "=", scope.platformId)
        .where("tenantId", "=", scope.tenantId)
        .executeTakeFirst();
      const uses = await transaction.deleteFrom("answerUse")
        .where("platformId", "=", scope.platformId)
        .where("tenantId", "=", scope.tenantId)
        .executeTakeFirst();
      return Number(sources.numDeletedRows + questions.numDeletedRows + uses.numDeletedRows);
    });
  }
}

function noteFieldsOf(note: NoteRow | undefined): Pick<SourceSummary, "replaces" | "text">
{
  return note === undefined
    ? { text: null, replaces: null }
    : { text: note.text, replaces: replacedOf(note) };
}

function sourceKindOf(kind: string): SourceSummary["kind"]
{
  if (kind === "SITE" || kind === "FILE" || kind === "NOTE") return kind;
  throw new Error(`Unknown source kind ${kind}`);
}

function unansweredKindOf(kind: string): UnansweredKind
{
  const known = unansweredKinds.find((candidate) => candidate === kind);
  if (known === undefined) throw new Error(`Unknown kind of unanswered question ${kind}`);
  return known;
}

/** The two passages that disagreed, when the question is a disagreement. */
function disagreeingOf(row: DisagreementColumns): readonly SeenPassage[]
{
  const { passageFirstKey, passageFirstVersion, passageSecondKey, passageSecondVersion } = row;
  if (
    passageFirstKey === null || passageFirstVersion === null || passageSecondKey === null
    || passageSecondVersion === null
  )
  {
    return [];
  }
  return [
    { key: passageFirstKey, version: passageFirstVersion },
    { key: passageSecondKey, version: passageSecondVersion },
  ];
}

function sourceLanguageOf(language: string): SourceLanguage
{
  const known = sourceLanguages.find((candidate) => candidate === language);
  if (known === undefined) throw new Error(`Unknown source language ${language}`);
  return known;
}

/** A note is one document of one passage. */
function noteVersion(sourceId: string, address: string, text: string): VersionToSave
{
  return {
    sourceId,
    address,
    title: null,
    textHash: createHash("sha256").update(text).digest("hex"),
    scanned: false,
    passages: [{ path: "note", parentPath: null, heading: null, text, scanned: false }],
  };
}

function leaseEnd(at: Date, leaseSeconds: number): Date
{
  return new Date(at.getTime() + leaseSeconds * 1000);
}

interface OriginalRow extends Original
{
  readonly address: string;
  readonly title: string | null;
}

/**
 * The name of a file as the Knowledge Base kept it: the last part of the address when it has an extension, as an upload
 * is named by its file, and otherwise the title when there is one. A note or a page with neither has no file name.
 */
function fileNameOf(address: string, title: string | null): string | null
{
  const last = address.split("/").pop() ?? "";
  const fromAddress = address.startsWith("note:") ? "" : decodedPart(last.split(/[?#]/)[0] ?? "");
  if (/^[^/\\]+\.[A-Za-z0-9]{1,8}$/.test(fromAddress) && !hasControlCharacter(fromAddress))
  {
    return fromAddress;
  }
  const named = title?.trim() ?? "";
  return named === "" || /[/\\]/.test(named) || hasControlCharacter(named)
    ? null
    : named;
}

function hasControlCharacter(text: string): boolean
{
  for (let index = 0; index < text.length; index += 1)
  {
    if (text.charCodeAt(index) < 32) return true;
  }
  return false;
}

function decodedPart(part: string): string
{
  try
  {
    return decodeURIComponent(part);
  }
  catch
  {
    return "";
  }
}

/**
 * The part of a read's query that leaves out a source limited to other agents, and one for the team only when the
 * asker is not the team. The source is `s`. A call with no agent sees every source; with one, a source answers when it
 * has no list or the list has the agent, and does not leave it out, and when it is not for the team only or the asker is
 * the team. A call that does not say who asks is a customer's.
 */
function answersFor(scope: KnowledgeScope): RawBuilder<boolean>
{
  if (scope.agentId === undefined) return sql<boolean>`true`;
  const forThisAsker = scope.asker === "TEAM" ? sql<boolean>`true` : sql<boolean>`NOT s.team_only`;
  return sql<boolean>`((s.agent_ids IS NULL OR ${scope.agentId}::text = ANY(s.agent_ids))
        AND NOT ${scope.agentId}::text = ANY(s.except_agent_ids) AND ${forThisAsker})`;
}

/** Whether one of these passages is of what a person or a group keeps, also when the transaction does not name them. */
async function anyKept(
  transaction: Kysely<DB>,
  passages: readonly (SeenPassage | undefined)[],
): Promise<boolean>
{
  const documents = passages.flatMap((passage) =>
  {
    const parsed = passage === undefined ? null : parsePassageKey(passage.key);
    return parsed === null ? [] : [parsed.documentId];
  });
  if (documents.length === 0) return false;
  // A document is always of a source, so one whose source is not there is of somebody that the transaction does not name.
  const kept = await transaction.selectFrom("document").leftJoin("source", "source.id", "document.sourceId")
    .select("document.id").where("document.id", "in", documents)
    .where((where) => where.or([where("source.id", "is", null), where("source.ownerId", "is not", null)]))
    .limit(1).executeTakeFirst();
  return kept !== undefined;
}

interface SourceToKeep extends SourceToAdd
{
  /** Whoever keeps it; absent for a source of the customer. */
  readonly ownerId?: string;
  readonly uploadLink?: string;
}

/**
 * Adds a site or a file. The address is the source's within its tenant and its owner, so one that is there already is given back as it
 * is, and one that was removed starts again: its versions are closed, so that nothing it said before answers. A site of the
 * platform that was removed keeps the platform's id for itself, so the address goes to a new source.
 */
async function addOrRestore(
  transaction: Kysely<DB>,
  scope: KnowledgeScope,
  source: SourceToKeep,
): Promise<AddedUpload>
{
  const given = {
    language: source.language,
    uploadLink: source.uploadLink ?? null,
    ...sourceAgentsOf(source.agentIds),
    ...(source.checkIntervalSeconds === undefined
      ? {}
      : { checkIntervalSeconds: source.checkIntervalSeconds }),
  };
  const ownerId = source.ownerId ?? null;
  const insert = transaction.insertInto("source")
    .values({ kind: source.kind, address: source.address, ownerId, ...given })
    .onConflict((conflict) => conflict.doNothing())
    .returning("id");
  const inserted = await insert.executeTakeFirst();
  if (inserted !== undefined) return { sourceId: inserted.id, added: true };
  const existing = await transaction.selectFrom("source").select(["id", "removedAt", "siteHasSignIn"])
    .where("platformId", "=", scope.platformId).where("tenantId", "=", scope.tenantId)
    .where("ownerId", "is not distinct from", ownerId)
    .where("kind", "=", source.kind).where("address", "=", source.address)
    .forUpdate().executeTakeFirstOrThrow();
  if (existing.removedAt === null) return { sourceId: existing.id, added: false };
  if (existing.siteHasSignIn !== null)
  {
    await freeAddress(transaction, existing.id, source.address);
    return { sourceId: (await insert.executeTakeFirstOrThrow()).id, added: true };
  }
  await forgetVersions(transaction, existing.id);
  await transaction.updateTable("source").set({
    ...given,
    removedAt: null,
    lastCheckedAt: null,
    lastError: null,
    nextCheckAt: sql`now()`,
  }).where("id", "=", existing.id).execute();
  return { sourceId: existing.id, added: true };
}

function leftOutOf(rows: readonly LeftOutRow[], sourceId: string): readonly LeftOut[]
{
  return rows.filter((row) => row.sourceId === sourceId).flatMap((row): readonly LeftOut[] =>
  {
    const code = knownProblemCode(row.reason);
    if (code === "GROUP_LEFT") return [{ code, address: row.address }];
    return code === "ROUND_FULL" ? [{ code, address: null }] : [];
  });
}

function roundFieldOf(round: RoundCountRow | undefined, removed: boolean): RoundProgress | null
{
  return round === undefined || removed ? null : { read: Number(round.read), found: Number(round.found) };
}

/** The round of a site that is being read: its addresses, which only say where the reading has come to. */
async function forgetRound(transaction: Kysely<DB>, sourceId: string): Promise<void>
{
  await transaction.deleteFrom("siteAddress").where("sourceId", "=", sourceId).execute();
}

interface RoundCountRow
{
  readonly sourceId: string;
  readonly read: string;
  readonly found: string;
}

interface LeftOutRow
{
  readonly sourceId: string;
  readonly address: string;
  readonly reason: string;
}

interface CountRow
{
  readonly count: string;
}

interface IdleRow
{
  readonly idle: boolean;
}

interface CharactersRow
{
  readonly characters: string;
}

interface AddressRow
{
  readonly address: string;
}

interface RoundAddressRow
{
  readonly address: string;
  readonly groupKey: string;
  readonly depth: number;
}

/** Closes what a source that comes back said, and deletes what never answered, so that nobody is asked about it any more. */
async function forgetVersions(transaction: Kysely<DB>, sourceId: string): Promise<void>
{
  await forgetRound(transaction, sourceId);
  const documents = transaction.selectFrom("document").select("id").where("sourceId", "=", sourceId);
  await transaction.updateTable("documentVersion").set({ closedAt: sql`now()` }).where("closedAt", "is", null)
    .where("documentId", "in", documents).execute();
  await transaction.deleteFrom("documentVersion").where("confirmedAt", "is", null)
    .where("documentId", "in", documents).execute();
}

/**
 * The pages of a site, or the one of this address, stop answering, and nobody is asked about them any more. What a
 * person confirmed or refused is kept, so that a page that comes back with the same text needs no word again.
 */
interface HeldSite extends Pick<SiteToKeep, "address" | "language">
{
  readonly siteHasSignIn: boolean | null;
}

/** The site as it was added, held until the transaction ends, so that nothing comes into one that is being removed. */
async function holdSite(
  transaction: Kysely<DB>,
  scope: KnowledgeScope,
  siteId: string,
): Promise<HeldSite>
{
  const site = await transaction.selectFrom("source").select(["address", "language", "siteHasSignIn"])
    .where("platformId", "=", scope.platformId).where("tenantId", "=", scope.tenantId)
    .where("id", "=", siteId).where("removedAt", "is", null).where("siteHasSignIn", "is not", null)
    .forUpdate().executeTakeFirst();
  if (site === undefined) throw new SiteNotKeptError();
  return { ...site, language: sourceLanguageOf(site.language) };
}

/** Says once that a page could not be read: again for the same address, only the reason changes. */
async function openProblem(
  transaction: Kysely<DB>,
  scope: KnowledgeScope,
  sourceId: string,
  address: string,
  reason: string,
): Promise<void>
{
  const open = await transaction.updateTable("sourceProblem").set({ reason })
    .where("platformId", "=", scope.platformId).where("tenantId", "=", scope.tenantId)
    .where("sourceId", "=", sourceId).where("address", "=", address).where("resolvedAt", "is", null)
    .executeTakeFirst();
  if (open.numUpdatedRows > 0n) return;
  await transaction.insertInto("sourceProblem").values({ sourceId, address, reason }).execute();
}

/** The problems of a source, or the one of this address, are over. */
async function endProblems(
  transaction: Kysely<DB>,
  scope: KnowledgeScope,
  sourceId: string,
  address?: string,
): Promise<void>
{
  const open = transaction.updateTable("sourceProblem").set({ resolvedAt: sql`now()` })
    .where("platformId", "=", scope.platformId).where("tenantId", "=", scope.tenantId)
    .where("sourceId", "=", sourceId).where("resolvedAt", "is", null);
  await (address === undefined ? open : open.where("address", "=", address)).execute();
}

/**
 * The address of another page of the site that already says exactly this at the same path, for an address that is not
 * there yet: a session in the query, under a name that nobody knows, does not make one page two. A reading that waits
 * or was refused counts, so that nobody is asked the same twice.
 */
async function addressOfSameText(
  transaction: Kysely<DB>,
  siteId: string,
  page: SitePageToSave,
): Promise<string | null>
{
  const there = await transaction.selectFrom("document").select("address")
    .where("sourceId", "=", siteId).where("removedAt", "is", null)
    .where(
      sql<string>`regexp_replace(address, '[?][^#]*', '', 'g')`,
      "=",
      page.address.replace(/\?[^#]*/gu, ""),
    )
    .where((where) =>
      where.or([
        where("address", "=", page.address),
        where.exists(
          where.selectFrom("documentVersion").select("documentVersion.id")
            .whereRef("documentVersion.documentId", "=", "document.id")
            .where("documentVersion.textHash", "=", page.textHash)
            .where((version) =>
              version.or([
                version("documentVersion.closedAt", "is", null),
                version("documentVersion.confirmedAt", "is", null),
              ])
            ),
        ),
      ])
    )
    .orderBy(sql`address = ${page.address}`, "desc").orderBy("address").limit(1).executeTakeFirst();
  return there?.address ?? null;
}

async function forgetPages(transaction: Kysely<DB>, siteId: string, address?: string): Promise<number>
{
  const there = transaction.updateTable("document").set({ removedAt: sql`now()` })
    .where("sourceId", "=", siteId).where("removedAt", "is", null).returning("id");
  const gone = await (address === undefined ? there : there.where("address", "=", address)).execute();
  if (gone.length === 0) return 0;
  await transaction.deleteFrom("documentVersion").where("documentId", "in", gone.map(({ id }) => id))
    .where("confirmedAt", "is", null).where("refusedAt", "is", null).execute();
  return gone.length;
}

/** Takes the address from a source that was removed, for another one to have it: an address is of one source at a time. */
async function freeAddress(transaction: Kysely<DB>, sourceId: string, address: string): Promise<void>
{
  const mark = `#removed-${sourceId}`;
  await transaction.updateTable("source").set({
    address: address.slice(0, longestAddress - mark.length) + mark,
  })
    .where("id", "=", sourceId).execute();
}

/** The agents a source answers for as the columns keep them: no list says every agent, and each id is kept once. */
function sourceAgentsOf(
  agentIds: readonly string[] | null | undefined,
  exceptAgentIds: readonly string[] = [],
  teamOnly = false,
): SourceAgents
{
  return {
    agentIds: agentIds === undefined || agentIds === null ? null : [...new Set(agentIds)],
    exceptAgentIds: [...new Set(exceptAgentIds)],
    teamOnly,
  };
}

async function insertSource(
  transaction: Kysely<DB>,
  source: Omit<SourceToAdd, "agentIds">,
  agents: SourceAgents,
  replaces?: PassageInVersion,
): Promise<string>
{
  const inserted = await transaction.insertInto("source").values({
    kind: source.kind,
    address: source.address,
    language: source.language,
    ...(source.checkIntervalSeconds === undefined
      ? {}
      : { checkIntervalSeconds: source.checkIntervalSeconds }),
    saidById: source.saidById ?? null,
    replacesKey: replaces?.key ?? null,
    replacesVersion: replaces?.version ?? null,
    ...agents,
  }).returning("id").executeTakeFirstOrThrow();
  return inserted.id;
}

/** The text of a passage without the line of the headings above it, which it starts with when it has a heading. */
function bodyOf(passage: RawBuilder<unknown>): RawBuilder<string>
{
  return sql<string>`CASE
    WHEN strpos(${passage}.text, E'\n') > 0
      AND right(split_part(${passage}.text, E'\n', 1), length(${passage}.heading)) = ${passage}.heading
    THEN substr(${passage}.text, strpos(${passage}.text, E'\n') + 1) ELSE ${passage}.text END`;
}

/**
 * The notes that correct this document go with the text they correct when only the headings above it change: to the same
 * path, or to the only new path that has the text when theirs is not there any more. It compares this version, which has
 * just come into force, with the one in force before it, so a text that was already somewhere else is never taken for
 * the one that was corrected. A note whose passage had already changed, or whose text is not found, stays as it is.
 */
async function moveCorrections(transaction: Kysely<DB>, versionId: string): Promise<void>
{
  await sql`
    WITH in_force AS (
      SELECT v.id, v.number, v.document_id, d.platform_id, d.tenant_id, 'd_' || v.document_id || '/' AS key_start
      FROM document_version v JOIN document d ON d.id = v.document_id
      WHERE v.id = ${versionId}
    ), before AS (
      SELECT v.id FROM document_version v JOIN in_force ON v.document_id = in_force.document_id
      WHERE v.number < in_force.number AND v.confirmed_at IS NOT NULL
      ORDER BY v.number DESC LIMIT 1
    ), corrected AS (
      SELECT note.id, note.replaces_key, note.replaces_version, was.path, was.text, ${
        bodyOf(sql`was`)
      } AS body
      FROM in_force
      JOIN source note ON note.platform_id = in_force.platform_id AND note.tenant_id = in_force.tenant_id
        AND note.kind = 'NOTE' AND note.removed_at IS NULL
        AND starts_with(note.replaces_key, in_force.key_start)
      JOIN before ON true
      JOIN passage was ON was.version_id = before.id AND was.path = substr(note.replaces_key, 40)
      JOIN document_version read_one ON read_one.document_id = in_force.document_id
        AND read_one.number = note.replaces_version
      JOIN passage as_read ON as_read.version_id = read_one.id AND as_read.path = was.path
        AND as_read.text = was.text
    ), found AS (
      SELECT corrected.id, corrected.replaces_key, corrected.replaces_version, min(p.path) AS path
      FROM corrected
      JOIN in_force ON true
      JOIN passage p ON p.version_id = in_force.id AND ${bodyOf(sql`p`)} = corrected.body
      WHERE CASE
        WHEN EXISTS (SELECT 1 FROM passage there WHERE there.version_id = in_force.id AND there.path = corrected.path)
        THEN p.path = corrected.path AND p.text <> corrected.text
        ELSE NOT EXISTS (
          SELECT 1 FROM passage was JOIN before ON was.version_id = before.id WHERE was.path = p.path
        ) END
      GROUP BY corrected.id, corrected.replaces_key, corrected.replaces_version
      HAVING count(*) = 1
    )
    UPDATE source SET replaces_key = in_force.key_start || found.path, replaces_version = in_force.number
    FROM found, in_force
    WHERE source.id = found.id AND source.platform_id = in_force.platform_id AND source.tenant_id = in_force.tenant_id
      AND source.replaces_key = found.replaces_key AND source.replaces_version = found.replaces_version`
    .execute(transaction);
}

async function insertVersion(transaction: Kysely<DB>, version: VersionToSave): Promise<SavedVersion>
{
  const source = await transaction.selectFrom("source").select("language").where("id", "=", version.sourceId)
    .executeTakeFirstOrThrow();
  const existing = await transaction.selectFrom("document").select("id")
    .where("sourceId", "=", version.sourceId).where("address", "=", version.address).executeTakeFirst();
  const documentId = existing?.id ?? (await transaction.insertInto("document").values({
    sourceId: version.sourceId,
    address: version.address,
    title: version.title,
  }).returning("id").executeTakeFirstOrThrow()).id;
  const waits = version.confirmation?.kind === "WAITS";
  const refused = await transaction.selectFrom("documentVersion").select(["id", "number"])
    .where("documentId", "=", documentId).where("refusedAt", "is not", null)
    .where("textHash", "=", version.textHash).executeTakeFirst();
  // The title goes with what answers: the one of a reading that waits is not shown beside a text that was confirmed.
  await transaction.updateTable("document").set({
    removedAt: null,
    ...(waits || refused !== undefined ? {} : { title: version.title }),
  })
    .where("id", "=", documentId).execute();
  const waiting = await transaction.selectFrom("documentVersion").select(["id", "number", "textHash"])
    .where("documentId", "=", documentId).where("confirmedAt", "is", null).where("refusedAt", "is", null)
    .executeTakeFirst();
  if (waits && waiting?.textHash === version.textHash)
  {
    return { documentId, versionId: waiting.id, version: waiting.number, changed: false };
  }
  if (waiting !== undefined)
  {
    await transaction.deleteFrom("documentVersion").where("id", "=", waiting.id).execute();
  }
  const open = await transaction.selectFrom("documentVersion").select(["id", "number", "textHash"])
    .where("documentId", "=", documentId).where("closedAt", "is", null).executeTakeFirst();
  if (open?.textHash === version.textHash)
  {
    return { documentId, versionId: open.id, version: open.number, changed: false };
  }
  // The person was asked about this text and said no: it does not answer, and nobody is asked again.
  if (refused !== undefined)
  {
    return { documentId, versionId: refused.id, version: refused.number, changed: false };
  }
  if (open !== undefined && !waits)
  {
    await transaction.updateTable("documentVersion").set({ closedAt: sql`now()` }).where("id", "=", open.id)
      .execute();
  }
  // A source that came back has only closed versions, and their numbers are taken.
  const last = await transaction.selectFrom("documentVersion").select((select) =>
    select.fn.max("number").as("number")
  )
    .where("documentId", "=", documentId).executeTakeFirst();
  const number = (last?.number ?? 0) + 1;
  const saved = await transaction.insertInto("documentVersion").values({
    documentId,
    number,
    textHash: version.textHash,
    scanned: version.scanned,
    ...(waits ? { closedAt: sql`now()`, confirmedAt: null } : {}),
    guidanceDigest: version.confirmation?.kind === "GUIDANCE" ? version.confirmation.digest : null,
  }).returning("id").executeTakeFirstOrThrow();
  if (version.original !== undefined)
  {
    await transaction.insertInto("documentOriginal").values({
      versionId: saved.id,
      contentType: version.original.contentType,
      content: Buffer.from(version.original.content),
    }).execute();
  }
  let ordinal = 0;
  for (const passage of version.passages)
  {
    await transaction.insertInto("passage").values({
      versionId: saved.id,
      documentId,
      path: passage.path,
      parentPath: passage.parentPath,
      ordinal,
      heading: passage.heading,
      language: source.language,
      text: passage.text,
      scanned: passage.scanned,
      page: passage.page ?? null,
    }).execute();
    ordinal += 1;
  }
  if (!waits) await moveCorrections(transaction, saved.id);
  return { documentId, versionId: saved.id, version: number, changed: true };
}
