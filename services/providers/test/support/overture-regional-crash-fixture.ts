import { Mastra } from "@mastra/core/mastra";
import { createStep, createWorkflow } from "@mastra/core/workflows";
import type { PostgresStore } from "@mastra/pg";
import pino from "pino";
import { OvertureSettings } from "../../src/application/configurations/overture-configuration.ts";
import { OvertureRegionalAdmissionSchema } from "../../src/application/configurations/overture-configuration.ts";
import { createOvertureBatchProcessor } from "../../src/application/overture/overture-batch.ts";
import type { WriteOvertureSources } from "../../src/application/overture/overture-provider-output.ts";
import { createOvertureRegionalScanWorkflow } from "../../src/application/overture/overture-regional-scan-workflow.ts";
import { createOvertureRegionalWorkflow } from "../../src/application/overture/overture-regional-workflow.ts";
import type {
  IOvertureSource,
  OverturePlace,
} from "../../src/application/overture/overture-source-contract.ts";
import { providerLookup } from "./provider-lookup.ts";

const regionId = "019b0000-0000-7000-8000-000000000001";
const place: OverturePlace = {
  id: "crash-one",
  position: [0.75, 0.25],
  names: ["Fixture"],
  categoryCodes: ["fixture-b"],
  phones: ["+12025550123"],
  emails: [],
  links: [],
  addresses: [],
  confidence: null,
  operatingStatus: null,
  contentHash: "source",
};
const boundary = {
  municipalityCode: null,
  city: "Toronto",
  bbox: [0, 0, 1, 1],
  contentHash: "boundary",
};
/** The city input a regional acquisition starts from, with a taxonomy of several entries. */
export const crashAdmission = OvertureRegionalAdmissionSchema.parse({
  regionId,
  mode: "LIVE",
  parameters: {
    catalogUrl: "https://example.invalid/catalog",
    municipalityCode: null,
    categoryRoots: null,
  },
  boundary,
  boundaryRevision: { divisionId: "fixture", release: "2026-09-23.0", boundaryDigest: "a".repeat(64) },
  loadProfile: {
    catalogUrl: "https://example.invalid/catalog",
    intervalSeconds: 60,
    scanBatchSize: 1,
    writeBatchSize: 1,
    writeBatchGapMs: 500,
  },
  publication: {
    release: "2026-09-23.0",
    previousRelease: null,
    assets: [{ url: "https://example.invalid/places", size: 100, etag: "fixture", bbox: null }],
    changelog: [],
    taxonomy: {
      version: "2026-09-23.0",
      contentHash: "taxonomy",
      entries: [
        { code: "fixture-a", label: "Fixture A", hierarchy: ["fixture-a"] },
        { code: "fixture-b", label: "Fixture B", hierarchy: ["fixture-b"] },
        { code: "fixture-c", label: "Fixture C", hierarchy: ["fixture-c"] },
      ],
    },
  },
  fingerprint: "a".repeat(64),
  observedAt: "2026-11-25T00:00:00.000Z",
});

/** The same city as the input of a scan alone, for fixtures that start below the regional workflow. */
export const crashInput = { operationId: "crash-operation", admission: crashAdmission };

export type CrashHold = "before-confirmation" | "after-confirmation" | "none";

export function createOvertureCrashFixture(storage: PostgresStore, hold: CrashHold, notify: () => void)
{
  const cursors: number[] = [];
  const writes: string[] = [];
  const descriptions: (string | undefined)[] = [];
  const hang = (): Promise<never> =>
  {
    notify();
    return new Promise<never>(() =>
    {});
  };
  const batch: IOvertureSource["batch"] = async (_assets, cursor) =>
  {
    cursors.push(cursor.row);
    if (hold === "after-confirmation" && cursor.row === 1) return hang();
    return {
      places: [{ ...place, id: cursor.row === 0 ? place.id : "crash-two" }],
      cursor: cursor.row === 0 ? { asset: 0, row: 1 } : null,
      scanned: 1,
    };
  };
  const write: WriteOvertureSources = async (requests) =>
  {
    writes.push(...requests.map((request) => request.identifier.value));
    descriptions.push(...requests.map((request) => request.contribution.classifications?.[0]?.description));
    if (hold === "before-confirmation") return hang();
    return requests.map((request) => ({
      refusal: { identifier: request.identifier, reason: "NO_USABLE_PHONE" as const },
    }));
  };
  const providers = providerLookup(() => null);
  const scan = createOvertureRegionalScanWorkflow(
    createOvertureBatchProcessor(
      { batch },
      providers,
      () => Promise.resolve(new OvertureSettings(60, 1, 1, null, null)),
      write,
      pino({ enabled: false }),
      {
        classifyPoints: (requests) =>
          Promise.resolve(
            requests.map((request) => ({
              regionId: request.regionId,
              inside: request.points.map(() => true),
            })),
          ),
      },
    ),
    pino({ enabled: false }),
  );
  // The city is already pinned: admission only hands the frozen input to the scan, as the regional workflow expects.
  const admission = createWorkflow({
    id: "overture-crash-admission",
    inputSchema: OvertureRegionalAdmissionSchema,
    outputSchema: OvertureRegionalAdmissionSchema,
  }).then(createStep({
    id: "pin-crash-admission",
    inputSchema: OvertureRegionalAdmissionSchema,
    outputSchema: OvertureRegionalAdmissionSchema,
    execute: ({ inputData }) => Promise.resolve(OvertureRegionalAdmissionSchema.parse(inputData)),
  })).commit();
  const workflow = createOvertureRegionalWorkflow(admission, scan, {
    recordCompletion: (completion) => Promise.resolve(completion),
  });
  const mastra = new Mastra({
    storage,
    workflows: { workflow },
    logger: false,
    recovery: { workflows: "off" },
  });
  return { workflow, mastra, cursors, writes, descriptions };
}
