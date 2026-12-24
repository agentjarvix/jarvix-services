import { type Kysely, sql } from "kysely";
import type { ReminderScope } from "../../domain/repositories/reminder/i-reminder-repository.ts";
import { ApplicationIdSchema } from "../../domain/services/reminder/application-id.ts";
import type { DB } from "./generated/database.ts";

/** Runs the operation in one transaction that acts for the application and the tenant, and for nobody afterwards. */
export function inScope<Result>(
  database: Kysely<DB>,
  scope: ReminderScope,
  operation: (transaction: Kysely<DB>) => Promise<Result>,
): Promise<Result>
{
  return database.transaction().execute(async (transaction) =>
  {
    ApplicationIdSchema.parse(scope.applicationId);
    ApplicationIdSchema.parse(scope.tenantId);
    await sql`SELECT set_config('app.application_id', ${scope.applicationId}, true),
      set_config('app.tenant_id', ${scope.tenantId}, true)`.execute(transaction);
    return operation(transaction);
  });
}
