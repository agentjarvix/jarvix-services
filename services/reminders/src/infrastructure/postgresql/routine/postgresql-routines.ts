import { type Kysely, sql } from "kysely";
import { Routine } from "../../../domain/entities/routine/routine.ts";
import type {
  ReminderOwner,
  ReminderScope,
} from "../../../domain/repositories/reminder/i-reminder-repository.ts";
import type {
  IRoutineRepository,
  RoutineEntry,
  RoutineOutcome,
  RoutinePauseReason,
  RoutineRunRecorded,
  RoutineRunResult,
  RoutineSaved,
  RoutineTerms,
} from "../../../domain/repositories/routine/i-routine-repository.ts";
import { outcomeToRecord } from "../../../domain/services/routine/routine-run-outcome.ts";
import { inScope } from "../agent-transaction.ts";
import type { DB } from "../generated/database.ts";

/** A routine as one query returns it; its dates and times are read as the local text they are. */
interface RoutineRow
{
  readonly id: string;
  readonly ownerId: string;
  readonly ownerKind: string;
  readonly createdById: string | null;
  readonly name: string;
  readonly instructions: string;
  readonly startsOn: string;
  readonly runTime: string;
  readonly recurrence: unknown;
  readonly resultsInPrivate: boolean | null;
  readonly timeZone: string;
  readonly nextRunAt: string | null;
  readonly pauseReason: RoutinePauseReason | null;
  readonly running: boolean;
  readonly lastRunAt: string | null;
  readonly lastOutcome: RoutineOutcome | null;
}

interface NextRunRow
{
  readonly nextRunAt: Date | null;
}

interface ActiveRow
{
  readonly active: number;
  /** Whether the routine being saved was active before. */
  readonly was: boolean;
}

interface OpenedRow
{
  readonly runId: string | null;
}

interface EndedRow
{
  readonly paused: boolean | null;
}

function routineEntry(row: RoutineRow): RoutineEntry
{
  return {
    routine: new Routine({
      id: row.id,
      ownerId: row.ownerId,
      ownerKind: row.ownerKind,
      createdById: row.createdById,
      name: row.name,
      instructions: row.instructions,
      startsOn: row.startsOn,
      runTime: row.runTime,
      recurrence: row.recurrence,
      resultsInPrivate: row.resultsInPrivate ?? false,
    }),
    timeZone: row.timeZone,
    nextRunAt: row.nextRunAt,
    pauseReason: row.pauseReason,
    running: row.running,
    lastRunAt: row.lastRunAt,
    lastOutcome: row.lastOutcome,
  };
}

/** The routines in PostgreSQL, for the platform and agent of each call. */
export class PostgreSqlRoutines implements IRoutineRepository
{
  constructor(private readonly database: Kysely<DB>)
  {}

  save(scope: ReminderScope, routine: Routine, terms: RoutineTerms): Promise<RoutineSaved>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const paused = await transaction.selectFrom("routine").select("id")
        .where("id", "=", routine.id).where("pausedAt", "is not", null).executeTakeFirst();
      const nextRunAt = await this.nextRun(transaction, routine, terms);
      if (nextRunAt === null) return { status: "NEVER_RUNS" };
      if (paused === undefined && await this.isFull(transaction, routine, terms))
      {
        return { status: "MAXIMUM_ACTIVE" };
      }
      const content = {
        name: routine.name,
        instructions: routine.instructions,
        startsOn: routine.startsOn,
        runTime: routine.runTime,
        recurrence: JSON.stringify(routine.recurrence),
        timeZone: terms.timeZone,
        nextRunAt,
        resultsInPrivate: routine.resultsInPrivate ? true : null,
      };
      await transaction.insertInto("routine").values({
        ...content,
        id: routine.id,
        ownerId: routine.ownerId,
        ownerKind: routine.ownerKind,
        createdById: routine.createdById,
      }).onConflict((conflict) =>
        conflict.column("id").doUpdateSet({
          ...content,
          // What was kept from results sent in private is not for the Group.
          lastResult: sql`CASE WHEN routine.results_in_private AND NOT ${routine.resultsInPrivate}::boolean
            THEN NULL ELSE routine.last_result END`,
          lastOutcome: sql`CASE WHEN routine.results_in_private AND NOT ${routine.resultsInPrivate}::boolean
            THEN NULL ELSE routine.last_outcome END`,
        })
      ).execute();
      await this.tell(transaction, routine.id, "CHANGED", terms.toldById, terms.now);
      return this.saved(transaction, routine.id);
    });
  }

  find(scope: ReminderScope, owners: readonly ReminderOwner[]): Promise<readonly RoutineEntry[]>
  {
    return inScope(
      this.database,
      scope,
      async (transaction) =>
        (await this.rows(transaction).where("ownerId", "in", ownerIds(owners))
          .orderBy(sql`routine.paused_at IS NOT NULL`).orderBy(sql`routine.next_run_at NULLS LAST`).orderBy(
            "id",
          )
          .execute()).map(routineEntry),
    );
  }

  read(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    routineId: string,
  ): Promise<RoutineEntry | null>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const row = await this.rows(transaction).where("id", "=", routineId)
        .where("ownerId", "in", ownerIds(owners)).executeTakeFirst();
      return row === undefined ? null : routineEntry(row);
    });
  }

  pause(scope: ReminderScope, routineId: string, now: string, toldById: string | null): Promise<void>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const paused = await transaction.updateTable("routine").set({ pausedAt: now, pauseReason: "ASKED" })
        .where("id", "=", routineId).where("pausedAt", "is", null).returning("id").executeTakeFirst();
      if (paused !== undefined) await this.tell(transaction, routineId, "PAUSED", toldById, now);
    });
  }

  resume(
    scope: ReminderScope,
    routineId: string,
    createdById: string,
    terms: RoutineTerms,
  ): Promise<RoutineSaved>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const { routine } = routineEntry(
        await this.rows(transaction).where("id", "=", routineId).executeTakeFirstOrThrow(),
      );
      const nextRunAt = await this.nextRun(transaction, routine, terms);
      if (nextRunAt === null) return { status: "NEVER_RUNS" };
      if (await this.isFull(transaction, routine, terms)) return { status: "MAXIMUM_ACTIVE" };
      await transaction.updateTable("routine").set({
        pausedAt: null,
        pauseReason: null,
        failures: 0,
        nextRunAt,
        timeZone: terms.timeZone,
        createdById,
        // Results in private were for who created it, and so is what they left.
        ...(createdById === routine.createdById || !routine.resultsInPrivate
          ? {}
          : { resultsInPrivate: null, lastResult: null }),
        // With no result left for whoever takes it over, their first run is a first one.
        ...(createdById === routine.createdById
          ? {}
          : {
            lastOutcome: sql`CASE WHEN routine.last_result IS NULL OR routine.results_in_private THEN NULL
              ELSE routine.last_outcome END`,
          }),
      }).where("id", "=", routineId).execute();
      await this.tell(transaction, routineId, "RESUMED", terms.toldById, terms.now);
      return this.saved(transaction, routineId);
    });
  }

  runNow(scope: ReminderScope, routineId: string, now: string): Promise<boolean>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const { rows } = await sql<OpenedRow>`SELECT routine_open_run(${routineId}, ${now}::timestamptz,
        ${now}::timestamptz) AS "runId"`.execute(transaction);
      return (rows[0]?.runId ?? null) !== null;
    });
  }

  delete(scope: ReminderScope, routineId: string, now: string, toldById: string | null): Promise<void>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      // A run not told of yet goes with it.
      await sql`DELETE FROM reminder_notice WHERE delivered_at IS NULL AND body::jsonb ->> 'event' = 'routine.due'
        AND body::jsonb -> 'payload' ->> 'routineId' = ${routineId}`.execute(transaction);
      await this.tell(transaction, routineId, "DELETED", toldById, now);
      await transaction.deleteFrom("routine").where("id", "=", routineId).execute();
    });
  }

  recordRun(scope: ReminderScope, result: RoutineRunResult, now: string): Promise<RoutineRunRecorded | null>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const run = await transaction.selectFrom("routine").select([
        "name",
        "ownerId",
        "ownerKind",
        "createdById",
        "resultsInPrivate",
        "lastResult",
        "lastOutcome",
      ]).where("id", "=", result.routineId).where("runId", "=", result.runId).forUpdate().executeTakeFirst();
      if (run === undefined) return null;
      const firstRun = run.lastResult === null && (run.lastOutcome === null || run.lastOutcome === "FAILED");
      const outcome = outcomeToRecord(result.outcome, result.hasReport, firstRun);
      const { rows } = await sql<EndedRow>`SELECT routine_end_run(${result.routineId}, ${result.runId},
        ${outcome}, ${result.keepForNextTime}, ${now}::timestamptz) AS paused`.execute(transaction);
      const next = await transaction.selectFrom("routine").select("id").where("id", "=", result.routineId)
        .where("pausedAt", "is", null).where("nextRunAt", "is not", null).executeTakeFirst();
      const isPerson = run.ownerKind === "PERSON";
      return {
        outcome,
        paused: rows[0]?.paused === true,
        runsAgain: next !== undefined,
        firstRun,
        name: run.name,
        recipientId: isPerson || run.resultsInPrivate === true ? run.createdById : null,
        groupId: isPerson ? null : run.ownerId,
      };
    });
  }

  /** When a routine runs next, or null when its recurrence has ended. */
  private async nextRun(transaction: Kysely<DB>, routine: Routine, terms: RoutineTerms): Promise<Date | null>
  {
    const { rows } = await sql<
      NextRunRow
    >`SELECT routine_next_run(${routine.startsOn}::date, ${routine.runTime}::time,
      ${
        JSON.stringify(routine.recurrence)
      }::jsonb, ${terms.timeZone}, ${terms.now}::timestamptz) AS "nextRunAt"`
      .execute(transaction);
    return rows[0]?.nextRunAt ?? null;
  }

  /**
   * Whether the owner already has the most routines it may have active, for one that is not active yet. Saves of one owner
   * wait for each other, so two at once never pass the maximum together.
   */
  private async isFull(transaction: Kysely<DB>, routine: Routine, terms: RoutineTerms): Promise<boolean>
  {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended('routine:' || current_setting('app.platform_id')
      || ':' || current_setting('app.tenant_id') || ':' || current_setting('app.agent_id') || ':' || ${routine.ownerId}, 0))`
      .execute(transaction);
    const { rows } = await sql<
      ActiveRow
    >`SELECT count(*) FILTER (WHERE id <> ${routine.id})::integer AS active,
        COALESCE(bool_or(id = ${routine.id}), false) AS was
      FROM routine WHERE owner_id = ${routine.ownerId} AND owner_kind = ${routine.ownerKind}
        AND paused_at IS NULL AND next_run_at IS NOT NULL`.execute(transaction);
    const row = rows[0];
    return row !== undefined && !row.was && row.active >= terms.maximumActive;
  }

  private async tell(
    transaction: Kysely<DB>,
    routineId: string,
    action: string,
    byId: string | null,
    now: string,
  ): Promise<void>
  {
    if (byId === null) return;
    await sql`SELECT routine_tell(${routineId}, ${action}, ${byId}, ${now}::timestamptz)`.execute(
      transaction,
    );
  }

  private async saved(transaction: Kysely<DB>, routineId: string): Promise<RoutineSaved>
  {
    const row = await this.rows(transaction).where("id", "=", routineId).executeTakeFirstOrThrow();
    return { status: "SAVED", entry: routineEntry(row) };
  }

  private rows(database: Kysely<DB>)
  {
    return database.selectFrom("routine").select([
      "id",
      "ownerId",
      "ownerKind",
      "createdById",
      "name",
      "instructions",
      sql<string>`to_char(starts_on, 'YYYY-MM-DD')`.as("startsOn"),
      sql<string>`to_char(run_time, 'HH24:MI')`.as("runTime"),
      "recurrence",
      "resultsInPrivate",
      "timeZone",
      sql<string | null>`CASE WHEN paused_at IS NULL
        THEN to_char(next_run_at AT TIME ZONE time_zone, 'YYYY-MM-DD"T"HH24:MI') END`.as("nextRunAt"),
      sql<RoutinePauseReason | null>`pause_reason`.as("pauseReason"),
      sql<boolean>`run_id IS NOT NULL`.as("running"),
      sql<string | null>`to_char(last_run_at AT TIME ZONE time_zone, 'YYYY-MM-DD"T"HH24:MI')`.as("lastRunAt"),
      sql<RoutineOutcome | null>`last_outcome`.as("lastOutcome"),
    ]);
  }
}

function ownerIds(owners: readonly ReminderOwner[]): string[]
{
  return owners.map((owner) => owner.id);
}
