import { type Kysely, type Selectable, sql } from "kysely";
import { z } from "zod";
import type {
  WorkRequest,
  WorkRequestReference,
  WorkScope,
} from "../../domain/entities/line/work-request.ts";
import type {
  IWorkLine,
  SignOfLifeAnswer,
  WorkRequestToAdd,
} from "../../domain/repositories/line/i-work-line.ts";
import type { CodingRequest, DB } from "./generated/database.ts";

/** What a pod listens to: it says only that the line changed, and never whose request it was. */
export const lineChannel = "services_coding_line";

const StateSchema = z.enum(["WAITING", "RUNNING", "DONE"]);
const EndReasonSchema = z.enum(["ENDED", "LOST", "WAITED_TOO_LONG"]).nullable();

const databaseNow = sql<Date>`clock_timestamp()`;

function requestOf(row: Selectable<CodingRequest>): WorkRequest
{
  return {
    scope: { applicationId: row.applicationId, tenantId: row.tenantId },
    id: row.id,
    personId: row.personId,
    state: StateSchema.parse(row.state),
    limits: {
      tenantMost: row.tenantMost,
      timeLimitSeconds: row.timeLimitSeconds,
      moneyLimitUsd: Number(row.moneyLimitUsd),
    },
    endReason: EndReasonSchema.parse(row.endReason),
    machineSeconds: row.machineSeconds,
  };
}

async function ring(transaction: Kysely<DB>): Promise<void>
{
  await sql`SELECT pg_notify(${lineChannel}, '')`.execute(transaction);
}

/** The line in PostgreSQL. What is of one tenant runs as that tenant; only the giving of places looks at all of them. */
export class PostgreSqlWorkLine implements IWorkLine
{
  public constructor(private readonly database: Kysely<DB>)
  {}

  public add({ id, limits, longestWaitSeconds, personId, scope }: WorkRequestToAdd): Promise<WorkRequest>
  {
    return this.inScope(scope, async (transaction) =>
    {
      const added = await transaction.insertInto("codingRequest").values({
        id,
        personId,
        tenantMost: limits.tenantMost,
        timeLimitSeconds: limits.timeLimitSeconds,
        moneyLimitUsd: limits.moneyLimitUsd,
        waitsUntil: sql<Date>`clock_timestamp() + make_interval(secs => ${longestWaitSeconds}::integer)`,
      }).onConflict((conflict) => conflict.columns(["applicationId", "tenantId", "id"]).doNothing())
        .returningAll().executeTakeFirst();
      if (added !== undefined)
      {
        await ring(transaction);
        return requestOf(added);
      }
      return requestOf(
        await transaction.selectFrom("codingRequest").selectAll().where("id", "=", id)
          .executeTakeFirstOrThrow(),
      );
    });
  }

  public read({ id, scope }: WorkRequestReference): Promise<WorkRequest | null>
  {
    return this.inScope(scope, async (transaction) =>
    {
      const row = await transaction.selectFrom("codingRequest").selectAll().where("id", "=", id)
        .executeTakeFirst();
      return row === undefined ? null : requestOf(row);
    });
  }

  public async takePlace(places: number): Promise<WorkRequest | null>
  {
    const taken = await sql<Selectable<CodingRequest>>`SELECT * FROM coding_take_place(${places}::integer)`
      .execute(this.database);
    const row = taken.rows[0];
    return row === undefined ? null : requestOf(row);
  }

  public start({ id, scope }: WorkRequestReference): Promise<boolean>
  {
    return this.inScope(scope, async (transaction) =>
    {
      const started = await transaction.updateTable("codingRequest")
        .set({ startedAt: databaseNow, seenAt: databaseNow })
        .where("id", "=", id).where("state", "=", "RUNNING").where("startedAt", "is", null)
        .returning("id").executeTakeFirst();
      return started !== undefined;
    });
  }

  public signOfLife({ id, scope }: WorkRequestReference): Promise<SignOfLifeAnswer>
  {
    return this.inScope(scope, async (transaction) =>
    {
      const seen = await transaction.updateTable("codingRequest").set({ seenAt: databaseNow })
        .where("id", "=", id).where("state", "=", "RUNNING")
        .returning(
          sql<
            boolean
          >`coalesce(started_at + make_interval(secs => time_limit_seconds) > clock_timestamp(), true)`
            .as("hasTime"),
        ).executeTakeFirst();
      return seen?.hasTime === true ? "GO_ON" : "STOP";
    });
  }

  public end(reference: WorkRequestReference): Promise<WorkRequest | null>
  {
    const { id, scope } = reference;
    return this.inScope(scope, async (transaction) =>
    {
      const ended = await transaction.updateTable("codingRequest")
        .set({ state: "DONE", endReason: "ENDED", endedAt: databaseNow })
        .where("id", "=", id).where("state", "=", "RUNNING")
        .returningAll().executeTakeFirst();
      if (ended !== undefined)
      {
        await ring(transaction);
        return requestOf(ended);
      }
      const row = await transaction.selectFrom("codingRequest").selectAll().where("id", "=", id)
        .executeTakeFirst();
      return row === undefined ? null : requestOf(row);
    });
  }

  public async endOverdue(silentSeconds: number): Promise<readonly WorkRequest[]>
  {
    // Whoever ends them looks for the next request right after, so nobody else has to be told.
    const ended = await sql<
      Selectable<CodingRequest>
    >`SELECT * FROM coding_end_overdue(${silentSeconds}::integer)`
      .execute(this.database);
    return ended.rows.map(requestOf);
  }

  /** One transaction that acts for the application and the tenant, and for nobody afterwards. */
  private inScope<Result>(
    { applicationId, tenantId }: WorkScope,
    operation: (transaction: Kysely<DB>) => Promise<Result>,
  ): Promise<Result>
  {
    return this.database.transaction().execute(async (transaction) =>
    {
      await sql`SELECT set_config('app.application_id', ${applicationId}, true),
        set_config('app.tenant_id', ${tenantId}, true)`.execute(transaction);
      return operation(transaction);
    });
  }
}
