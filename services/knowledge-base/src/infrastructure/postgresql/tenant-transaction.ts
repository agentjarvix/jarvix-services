import { type Kysely, sql } from "kysely";
import { z } from "zod";
import type { KnowledgeScope } from "../../domain/repositories/i-knowledge-repository.ts";
import { ExternalIdSchema } from "../../domain/services/external-id.ts";
import type { DB } from "./generated/database.ts";

const OwnerIdsSchema = z.array(z.uuid());

/**
 * Runs the operation in one transaction that acts for the platform and the tenant, and for nobody afterwards. What a
 * person or a group keeps is there only when the scope names them.
 */
export function inScope<Result>(
  database: Kysely<DB>,
  scope: KnowledgeScope,
  operation: (transaction: Kysely<DB>) => Promise<Result>,
): Promise<Result>
{
  return database.transaction().execute(async (transaction) =>
  {
    ExternalIdSchema.parse(scope.platformId);
    ExternalIdSchema.parse(scope.tenantId);
    const { owners = [] } = scope;
    const named = owners === "EVERY" ? [] : OwnerIdsSchema.parse(owners);
    await sql`SELECT set_config('app.platform_id', ${scope.platformId}, true),
      set_config('app.tenant_id', ${scope.tenantId}, true),
      set_config('app.owner_ids', ${named.join(",")}, true),
      set_config('app.every_owner', ${owners === "EVERY" ? "on" : ""}, true)`.execute(transaction);
    return operation(transaction);
  });
}
