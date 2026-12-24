import { createHash } from "node:crypto";
import type pg from "pg";
import { ElasticsearchProviderRepository } from "../../src/infrastructure/elasticsearch/provider/elasticsearch-provider-repository.ts";
import {
  type ProviderSourceRequest,
  ProviderSourceRequestSchema,
} from "../../src/infrastructure/provider-write/provider-write-contract.ts";
import { ProviderWriter } from "../../src/infrastructure/provider-write/provider-writer.ts";

export function sourceRequest(
  requestId: string,
  system = "RECEITA_FEDERAL",
  recordId = requestId,
  named = false,
): ProviderSourceRequest
{
  const identifier = { system: system === "OVERTURE" ? "GERS" : "CNPJ", value: recordId };
  const origin = { system, recordId };
  const phoneSuffix = String(
    createHash("sha256").update(`${system}:${recordId}`).digest().readUInt32BE(0) % 10000000,
  ).padStart(7, "0");
  return ProviderSourceRequestSchema.parse({
    requestId,
    identifier,
    contribution: {
      identifiers: [identifier],
      sources: [{
        ...origin,
        presence: "PRESENT",
        producerVersion: 4,
        sourceRelease: "2026-10",
        contentHash: `content-${requestId}`,
        observedAt: "2026-10-25T00:00:00.000Z",
        assessedAt: "2026-10-25T00:00:00.000Z",
      }],
      contactCandidates: [{ kind: "PHONE", value: named ? "+554532220000" : `+1202${phoneSuffix}`, origin }],
      ...(named
        ? {
          names: [{ value: "Instalações São João", kind: "TRADE", origin }],
          locations: [{
            regionId: "019b0000-0000-7000-8000-000000000001",
            street: "Rua das Flores",
            number: "12",
            origin,
          }],
        }
        : {}),
    },
  });
}

/** The Provider writer over a test database pool and a test Elasticsearch, with the repository it writes through. */
export function createProviderSourceFixture(
  pool: pg.Pool,
  node: string,
  fetchRequest: typeof fetch = fetch,
  indexPrefix?: string,
)
{
  const repository = new ElasticsearchProviderRepository(
    node,
    undefined,
    undefined,
    fetchRequest,
    indexPrefix,
  );
  return { repository, writer: new ProviderWriter(pool, repository) };
}

/** Complete explicit refusals preserve real bulk identities without applying an ES mutation. */
export function rejectProviderBulk(body: string, status: number): Response
{
  const lines = body.trim().split("\n");
  const items = lines.filter((_, index) => index % 2 === 0).map((line) =>
  {
    const value: unknown = JSON.parse(line);
    if (typeof value !== "object" || value === null) throw new Error("Invalid bulk action");
    const action = "create" in value ? "create" : "index" in value ? "index" : null;
    const metadata: unknown = action === "create" && "create" in value
      ? value.create
      : action === "index" && "index" in value
      ? value.index
      : null;
    if (
      action === null || typeof metadata !== "object" || metadata === null
      || !("_index" in metadata) || !("_id" in metadata)
    ) throw new Error("Invalid bulk identity");
    return {
      [action]: {
        _index: metadata._index,
        _id: metadata._id,
        status,
        error: { type: "fixture_explicit_rejection", reason: "Rejected without mutation" },
      },
    };
  });
  return Response.json({ errors: true, items });
}
