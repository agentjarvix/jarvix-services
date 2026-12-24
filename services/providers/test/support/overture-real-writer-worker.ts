import pg from "pg";
import { createOvertureRealWriterFixture } from "./overture-real-writer-fixture.ts";
import { crashInput } from "./overture-regional-crash-fixture.ts";

/** The parent test's database on the shared devbox PostgreSQL. */
const connectionString = process.argv[2];
const schema = process.argv[3];
const phase = process.argv[4];
/** The parent test's endpoint and index prefix on the shared devbox Elasticsearch. */
const node = process.argv[5];
const indexPrefix = process.argv[6];
if (
  connectionString === undefined || node === undefined || indexPrefix === undefined || schema === undefined
  || (phase !== "before-confirmation" && phase !== "after-confirmation")
)
{
  throw new Error("Real writer worker requires disposable storage and a phase");
}
const hang = (): Promise<never> =>
{
  process.send?.({ kind: "held", phase });
  return new Promise<never>(() =>
  {});
};
const pool = new pg.Pool({ connectionString, max: 4 });
const fixture = createOvertureRealWriterFixture(
  connectionString,
  node,
  schema,
  pool,
  async (input, options) =>
  {
    const response = await fetch(input, options);
    const url = new URL(input instanceof Request ? input.url : input);
    if (phase === "before-confirmation" && url.pathname.endsWith("/_bulk"))
    {
      if (!response.ok) throw new Error(`Elasticsearch bulk failed: ${String(response.status)}`);
      return hang();
    }
    return response;
  },
  () => phase === "after-confirmation" ? hang() : Promise.resolve(),
  indexPrefix,
);
await fixture.storage.init();
await fixture.repository.initialize();
await (await fixture.scan.createRun({ runId: `real-${phase}` })).start({ inputData: crashInput });
