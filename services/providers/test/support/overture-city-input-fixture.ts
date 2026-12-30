import { OvertureRegionalAdmissionSchema } from "../../src/application/configurations/overture-configuration.ts";

const regionId = "019b0000-0000-7000-8000-000000000001";
const boundary = {
  municipalityCode: null,
  city: "Toronto",
  bbox: [0, 0, 1, 1],
  contentHash: "boundary",
};
/** The input of one city, as a scan reads it, with a taxonomy of several entries. */
export const fixtureAdmission = OvertureRegionalAdmissionSchema.parse({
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
