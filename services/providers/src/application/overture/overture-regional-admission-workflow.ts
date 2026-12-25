import { compareOvertureReleases, OvertureImportError } from "@agentjarvix/sdk/overture";
import { createHash } from "node:crypto";
import type { Logger } from "pino";
import type { z } from "zod";
import type { ICities } from "../../domain/repositories/cities/i-cities.ts";
import type { OvertureLoadProfile } from "../../domain/repositories/provider/overture-load-profile.ts";
import {
  OvertureParameters,
  OvertureRegionalAdmissionSchema,
  type OvertureWorkflowInputSchema,
} from "../configurations/overture-configuration.ts";
import type { PipelineStore } from "../configurations/pipeline-configuration.ts";
import { createOvertureRecoveryWorkflow } from "./overture-recovery-workflow.ts";
import { type IOvertureSource } from "./overture-source-contract.ts";

const RegionalIdentitySchema = OvertureRegionalAdmissionSchema.pick({
  regionId: true,
  parameters: true,
  publication: true,
  boundary: true,
  boundaryRevision: true,
});

function regionalFingerprint(input: unknown): string
{
  return createHash("sha256").update(JSON.stringify(RegionalIdentitySchema.strip().parse(input))).digest(
    "hex",
  );
}

/** Pin one city, its published Division revision and the latest Places publication. */
export async function captureOvertureRegionalAdmission(
  repository: Pick<PipelineStore<unknown, unknown>, "readState" | "readConfiguration">,
  cities: Pick<ICities, "readRegions" | "readBoundaries">,
  source: Pick<IOvertureSource, "releases" | "publication">,
  readProfile: () => Promise<OvertureLoadProfile>,
  [regionId, mode]: z.output<typeof OvertureWorkflowInputSchema>,
  signal: AbortSignal,
  capturedPublication?: Awaited<ReturnType<IOvertureSource["publication"]>>,
): Promise<z.output<typeof OvertureRegionalAdmissionSchema>>
{
  signal.throwIfAborted();
  const control = await repository.readState(regionId, mode);
  if (control?.state !== "ENABLED")
  {
    throw new OvertureImportError("OVERTURE_CONTROL_PAUSED", true);
  }
  const configuration = await repository.readConfiguration(regionId);
  if (configuration === null) throw new OvertureImportError("OVERTURE_CONFIGURATION_MISSING");
  const loadProfile = await readProfile();
  const [region] = await cities.readRegions([regionId]);
  signal.throwIfAborted();
  if (
    region === undefined || region.kind !== "CITY" || region.deleted || region.boundaryDigest === null
  )
  {
    throw new OvertureImportError("OVERTURE_BOUNDARY_UNAVAILABLE", true);
  }
  const parameters = OvertureParameters.parse({
    catalogUrl: loadProfile.catalogUrl,
    municipalityCode: region.municipalityCode,
    categoryRoots: null,
  });
  const [revision] = await cities.readBoundaries([regionId]);
  signal.throwIfAborted();
  if (revision === undefined) throw new OvertureImportError("OVERTURE_BOUNDARY_UNAVAILABLE", true);
  const boundaryRevision = revision.revision;
  const boundary = {
    municipalityCode: region.municipalityCode,
    city: region.name,
    bbox: revision.bbox,
    contentHash: boundaryRevision.boundaryDigest,
    ...(region.countryCode === null ? {} : { countryCode: region.countryCode }),
  };
  let publication = capturedPublication;
  if (publication === undefined)
  {
    const releases = [...await source.releases(loadProfile.catalogUrl, signal)].sort(compareOvertureReleases);
    const release = releases.at(-1);
    if (release === undefined) throw new OvertureImportError("OVERTURE_RELEASE_UNAVAILABLE", true);
    publication = await source.publication(loadProfile.catalogUrl, release, signal);
    if (publication.release !== release) throw new OvertureImportError("OVERTURE_RELEASE_IDENTITY_CHANGED");
  }
  signal.throwIfAborted();
  const fingerprint = regionalFingerprint({ regionId, parameters, publication, boundary, boundaryRevision });
  return OvertureRegionalAdmissionSchema.parse({
    regionId,
    mode,
    parameters,
    boundary,
    loadProfile,
    boundaryRevision,
    publication,
    fingerprint,
    observedAt: new Date().toISOString(),
  });
}

/** Revalidate the dispatch input before any Provider writes. */
export function createOvertureRegionalAdmissionWorkflow(
  repository: Pick<PipelineStore<unknown, unknown>, "readState" | "readConfiguration">,
  cities: Pick<ICities, "readRegions" | "readBoundaries">,
  source: Pick<IOvertureSource, "releases" | "publication">,
  logger: Logger,
  readProfile: () => Promise<OvertureLoadProfile>,
)
{
  return createOvertureRecoveryWorkflow(
    "overture-regional-admission",
    OvertureRegionalAdmissionSchema,
    OvertureRegionalAdmissionSchema,
    async (pinned, signal) =>
    {
      if (pinned.loadProfile === undefined)
      {
        throw new OvertureImportError("OVERTURE_INPUT_CHANGED");
      }
      const current = await captureOvertureRegionalAdmission(
        repository,
        cities,
        source,
        readProfile,
        [pinned.regionId, pinned.mode],
        signal,
      );
      if (current.fingerprint !== pinned.fingerprint) throw new OvertureImportError("OVERTURE_INPUT_CHANGED");
      return pinned;
    },
    logger,
  );
}
