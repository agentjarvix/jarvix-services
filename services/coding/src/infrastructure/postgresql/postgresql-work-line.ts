import { type Kysely, type Selectable, sql } from "kysely";
import { z } from "zod";
import type {
  WorkRequest,
  WorkRequestReference,
  WorkScope,
} from "../../domain/entities/line/work-request.ts";
import type { WorkOutcome } from "../../domain/entities/work/work-result.ts";
import type {
  IWorkLine,
  SignOfLifeAnswer,
  WorkRequestToAdd,
  WorkUsage,
  WorkUsageQuery,
} from "../../domain/repositories/line/i-work-line.ts";
import type { CodingRequest, DB } from "./generated/database.ts";

/** What a pod listens to: it says only that the line changed, and never whose request it was. */
export const lineChannel = "services_coding_line";

const StateSchema = z.enum(["WAITING", "RUNNING", "DONE"]);
const EndReasonSchema = z.enum(["ENDED", "LOST", "WAITED_TOO_LONG"]).nullable();
const OutcomeSchema = z.enum([
  "DONE",
  "TIME_LIMIT",
  "MONEY_LIMIT",
  "ACCOUNT_USED_UP",
  "ACCOUNT_BUSY",
  "WAITED_TOO_LONG",
  "COULD_NOT_START",
  "FAILED",
])
  .nullable();

/** A row of the usage, as its function names the columns. */
interface UsageRow
{
  readonly id: string;
  readonly tenantId: string;
  readonly agentId: string;
  readonly machineSeconds: number;
  readonly finishedAt: string;
}

interface ErasedRow
{
  readonly erased: boolean;
}

const databaseNow = sql<Date>`clock_timestamp()`;

function requestOf(row: Selectable<CodingRequest>): WorkRequest
{
  return {
    scope: { platformId: row.platformId, tenantId: row.tenantId, agentId: row.agentId },
    id: row.id,
    personId: row.personId,
    state: StateSchema.parse(row.state),
    limits: {
      tenantMost: row.tenantMost,
      timeLimitSeconds: row.timeLimitSeconds,
    },
    endReason: EndReasonSchema.parse(row.endReason),
    outcome: OutcomeSchema.parse(row.outcome),
    machineSeconds: row.machineSeconds,
  };
}

async function ring(transaction: Kysely<DB>): Promise<void>
{
  await sql`SELECT pg_notify(${lineChannel}, '')`.execute(transaction);
}

/** The line in PostgreSQL. What is of one agent runs as that agent; only the giving of places looks at all of them. */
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
        waitsUntil: sql<Date>`clock_timestamp() + make_interval(secs => ${longestWaitSeconds}::integer)`,
      }).onConflict((conflict) => conflict.columns(["platformId", "tenantId", "agentId", "id"]).doNothing())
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

  public expectToken({ id, scope }: WorkRequestReference, tokenHash: string): Promise<boolean>
  {
    return this.inScope(scope, async (transaction) =>
    {
      const kept = await transaction.updateTable("codingRequest").set({ computerTokenHash: tokenHash })
        .where("id", "=", id).where("state", "=", "RUNNING")
        .returning("id").executeTakeFirst();
      return kept !== undefined;
    });
  }

  public async byToken(tokenHash: string): Promise<WorkRequest | null>
  {
    const found = await sql<Selectable<CodingRequest>>`SELECT * FROM coding_by_token(${tokenHash})`
      .execute(this.database);
    const row = found.rows[0];
    return row === undefined ? null : requestOf(row);
  }

  public end(reference: WorkRequestReference, outcome: WorkOutcome): Promise<WorkRequest | null>
  {
    const { id, scope } = reference;
    return this.inScope(scope, async (transaction) =>
    {
      const ended = await transaction.updateTable("codingRequest")
        .set({
          state: "DONE",
          endReason: "ENDED",
          endedAt: databaseNow,
          outcome,
          computerTokenHash: null,
          settleAfter: databaseNow,
        })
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

  public async endOverdue(silentSeconds: number, startSeconds: number): Promise<readonly WorkRequest[]>
  {
    // Whoever ends them looks for the next request right after, so nobody else has to be told.
    const ended = await sql<
      Selectable<CodingRequest>
    >`SELECT * FROM coding_end_overdue(${silentSeconds}::integer, ${startSeconds}::integer)`
      .execute(this.database);
    return ended.rows.map(requestOf);
  }

  public async takeUnsettled(most: number): Promise<readonly WorkRequest[]>
  {
    const taken = await sql<Selectable<CodingRequest>>`SELECT * FROM coding_take_unsettled(${most}::integer)`
      .execute(this.database);
    return taken.rows.map(requestOf);
  }

  public async settled({ id, scope }: WorkRequestReference): Promise<void>
  {
    await this.inScope(
      scope,
      (transaction) =>
        transaction.updateTable("codingRequest").set({ settleAfter: null }).where("id", "=", id)
          .where("state", "=", "DONE").execute(),
    );
  }

  public endPerson(scope: WorkScope, personId: string): Promise<readonly string[]>
  {
    return this.endOpen(scope, personId);
  }

  public async forgetPerson(scope: WorkScope, personId: string): Promise<void>
  {
    await this.inScope(
      scope,
      (transaction) =>
        transaction.updateTable("codingRequest").set({ personId: null, settleAfter: null })
          .where("personId", "=", personId).where("state", "=", "DONE").execute(),
    );
  }

  public endAgent(scope: WorkScope): Promise<readonly string[]>
  {
    return this.endOpen(scope);
  }

  public forgetAgent(scope: WorkScope): Promise<boolean>
  {
    return this.inScope(scope, async (transaction) =>
    {
      const { rows: [row] } = await sql<ErasedRow>`SELECT coding_erase_agent() AS erased`
        .execute(transaction);
      return row?.erased === true;
    });
  }

  public async usage({ after, platformId, from, most, to }: WorkUsageQuery): Promise<readonly WorkUsage[]>
  {
    const found = await sql<UsageRow>`SELECT * FROM coding_usage(${platformId}, ${from}::timestamptz,
      ${to}::timestamptz, ${after?.finishedAt ?? null}::timestamptz, ${after?.requestId ?? null}::uuid,
      ${most}::integer)`.execute(this.database);
    return found.rows.map(({ agentId, finishedAt, id, machineSeconds, tenantId }) => ({
      requestId: id,
      tenantId,
      agentId,
      machineSeconds,
      finishedAt,
    }));
  }

  /** Ends what an agent has open, or only what one person has with it, and gives the ids of what is not settled. */
  private endOpen(scope: WorkScope, personId?: string): Promise<readonly string[]>
  {
    return this.inScope(scope, async (transaction) =>
    {
      const ended = await transaction.updateTable("codingRequest").set({
        state: "DONE",
        endReason: "ENDED",
        endedAt: databaseNow,
        outcome: "FAILED",
        computerTokenHash: null,
        settleAfter: databaseNow,
      }).where("state", "<>", "DONE")
        .$if(personId !== undefined, (query) => query.where("personId", "=", personId ?? null))
        .returning("id").execute();
      if (ended.length > 0) await ring(transaction);
      const unsettled = await transaction.selectFrom("codingRequest").select("id")
        .where("settleAfter", "is not", null)
        .$if(personId !== undefined, (query) => query.where("personId", "=", personId ?? null)).execute();
      return unsettled.map(({ id }) => id);
    });
  }

  /** One transaction that acts for the platform, the tenant and the agent, and for nobody afterwards. */
  private inScope<Result>(
    { agentId, platformId, tenantId }: WorkScope,
    operation: (transaction: Kysely<DB>) => Promise<Result>,
  ): Promise<Result>
  {
    return this.database.transaction().execute(async (transaction) =>
    {
      await sql`SELECT set_config('app.platform_id', ${platformId}, true),
        set_config('app.tenant_id', ${tenantId}, true), set_config('app.agent_id', ${agentId}, true)`.execute(
        transaction,
      );
      return operation(transaction);
    });
  }
}
