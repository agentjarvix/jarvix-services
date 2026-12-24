import pino from "pino";
import { describe, expect, it, vi } from "vitest";
import {
  OvertureParameters,
  OvertureSettings,
} from "../src/application/configurations/overture-configuration.ts";
import {
  type IPipelineControls,
  PipelineConfiguration,
  type PipelineControlKey,
  type PipelineControlState,
  type PipelineMode,
  type PipelineRegion,
  PipelineState,
  type PipelineStore,
} from "../src/application/configurations/pipeline-configuration.ts";
import { PipelineExecutionControls } from "../src/application/pipelines/pipeline-execution-controls.ts";

const regionId = "0199c19a-0000-7000-8000-000000000001";

const otherRegionId = "0199c19a-0000-7000-8000-000000000002";

const parameters = new OvertureParameters("https://fixture.invalid/overture", "4108304", ["home_services"]);

const settings = new OvertureSettings(60, 1000, 100, null, null);

const logger = pino({ level: "silent" });

function fixture()
{
  const states = new Map<string, PipelineState<OvertureSettings>>();
  const configurations = new Map<string, PipelineConfiguration<OvertureParameters>>();
  const cities = new Map<string, PipelineRegion>();
  const readConfiguration = vi.fn<PipelineStore<OvertureParameters, OvertureSettings>["readConfiguration"]>(
    (id) => Promise.resolve(configurations.get(id) ?? null),
  );
  const recordCompletion = vi.fn<PipelineStore<OvertureParameters, OvertureSettings>["recordCompletion"]>(
    (value) => Promise.resolve(value),
  );
  const repository: PipelineStore<OvertureParameters, OvertureSettings> = {
    readConfiguration,
    readConfigurations: vi.fn(() => Promise.resolve([...configurations.values()])),
    writeConfiguration: vi.fn((value) => Promise.resolve(value)),
    readStates: vi.fn(() => Promise.resolve([...states.values()])),
    readState: vi.fn((id: string, mode: PipelineMode) =>
      Promise.resolve(states.get(`${id}:${mode}`) ?? null)
    ),
    writeState: vi.fn((value) => Promise.resolve(value)),
    readCompletion: vi.fn(() => Promise.resolve(null)),
    recordCompletion,
  };
  const controls: IPipelineControls = {
    enabled: vi.fn(() =>
      Promise.resolve([...states.values()].map((state) => ({ regionId: state.regionId, mode: state.mode })))
    ),
    regions: vi.fn((ids: readonly string[]) => Promise.resolve(ids.flatMap((id) => cities.get(id) ?? []))),
  };
  const execution = new PipelineExecutionControls("overture-import", controls, repository, logger);
  const put = (
    key: PipelineControlKey,
    state: PipelineControlState = "ENABLED",
    value = settings,
  ): void =>
  {
    states.set(
      `${key.regionId}:${key.mode}`,
      new PipelineState({
        regionId: key.regionId,
        pipelineName: "overture-import",
        mode: key.mode,
        state,
        settings: value,
      }),
    );
    configurations.set(
      key.regionId,
      new PipelineConfiguration({ regionId: key.regionId, pipelineName: "overture-import", parameters }),
    );
    cities.set(key.regionId, {
      id: key.regionId,
      name: "Fixture city",
      kind: "CITY",
      municipalityCode: "7563",
    });
  };
  return {
    execution,
    controls,
    repository,
    states,
    configurations,
    cities,
    put,
    readConfiguration,
    recordCompletion,
  };
}

describe("pipeline schedule and hot execution controls", () =>
{
  it("keeps a stable slot identity inside one interval", async () =>
  {
    const value = fixture();
    value.put({ regionId, mode: "LIVE" });
    const first = await value.execution.due(new Date(60001));
    expect([...first.keys()]).toEqual([`${regionId}:LIVE:1`]);
    expect(await value.execution.due(new Date(119999))).toEqual(first);
    expect([...(await value.execution.due(new Date(120000))).keys()]).toEqual([`${regionId}:LIVE:2`]);
  });

  it("rechecks controls and city/configuration before admitting a scheduled request", async () =>
  {
    const value = fixture();
    value.put({ regionId, mode: "LIVE" }, "DRAINING");
    value.put({ regionId: otherRegionId, mode: "LIVE" });
    value.cities.set(otherRegionId, {
      id: otherRegionId,
      name: "State",
      kind: "STATE",
      municipalityCode: null,
    });
    expect((await value.execution.due(new Date(0))).size).toBe(0);
    value.put({ regionId, mode: "LIVE" });
    value.configurations.delete(regionId);
    expect((await value.execution.due(new Date(0))).size).toBe(0);
    value.put({ regionId, mode: "LIVE" });
    value.cities.set(regionId, {
      id: regionId,
      name: "State",
      kind: "STATE",
      municipalityCode: null,
    });
    expect((await value.execution.due(new Date(0))).size).toBe(0);
  });

  it("continues other regions after a configuration failure", async () =>
  {
    const value = fixture();
    value.put({ regionId, mode: "LIVE" });
    value.put({ regionId: otherRegionId, mode: "LIVE" });
    value.readConfiguration.mockRejectedValueOnce(
      new Error("Invalid persisted configuration"),
    );
    expect([...(await value.execution.due(new Date(0))).keys()]).toEqual([`${otherRegionId}:LIVE:0`]);
    expect(value.recordCompletion).not.toHaveBeenCalled();
  });

  it("allows admitted work to drain, pauses disabled/missing control and reads changed batch limits", async () =>
  {
    const value = fixture();
    const key: PipelineControlKey = { regionId, mode: "LIVE" };
    expect(await value.execution.currentSettings(key)).toBeNull();
    value.put(key, "DISABLED");
    expect(await value.execution.currentSettings(key)).toBeNull();
    const updated = new OvertureSettings(30, 10, 10, null, null);
    value.put(key, "DRAINING", updated);
    expect(await value.execution.currentSettings(key)).toEqual(updated);
    expect((await value.execution.due(new Date(0))).size).toBe(0);
  });
});
