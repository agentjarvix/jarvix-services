import { PostgresStore } from "@mastra/pg";
import { crashAdmission, createOvertureCrashFixture } from "./overture-regional-crash-fixture.ts";

/** The parent test's database on the shared devbox PostgreSQL. */
const connectionString = process.argv[2];
const hold = process.argv[3];
if (connectionString === undefined || (hold !== "before-confirmation" && hold !== "after-confirmation"))
{
  throw new Error("Crash worker requires a database and hold point");
}
const storage = new PostgresStore({
  id: "overture-crash",
  connectionString,
  schemaName: "overture_regional_crash",
  max: 4,
});
await storage.init();
const fixture = createOvertureCrashFixture(storage, hold, () => process.send?.({ kind: "held" }));
await (await fixture.workflow.createRun({ runId: `crash-${hold}` })).start({ inputData: crashAdmission });
