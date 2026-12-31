import { AccessRefused } from "@agentjarvix/sdk/access";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ChannelVerificationRecorder } from "../src/application/providers/channel-verification.ts";
import {
  ProviderSearch,
  type ProviderSearchDependencies,
} from "../src/application/providers/provider-search.ts";
import { ProviderTools } from "../src/application/providers/provider-tools.ts";
import { Provider } from "../src/domain/entities/provider/provider.ts";
import type { CityRegion } from "../src/domain/repositories/cities/i-cities.ts";
import type {
  IProviderHistoryRepository,
  ProviderCaseOwner,
  ProviderHistoryScope,
  ProviderTenantScope,
} from "../src/domain/repositories/provider/i-provider-history-repository.ts";
import type { ProviderSearchLocation } from "../src/domain/repositories/provider/provider-operations.ts";
import { providersMcpHttpServer } from "../src/infrastructure/mcp/providers-mcp-server.ts";
import type { ToolResultSize } from "../src/infrastructure/mcp/tool-result-size.ts";
import { InMemoryNeighborsOffers } from "./support/in-memory-neighbors-offers.ts";
import { providerSearchResultFixture } from "./support/provider-search-result-fixture.ts";

const cityId = "0199d000-0000-7000-8000-000000000011";
const neighborId = "0199d000-0000-7000-8000-000000000022";
const personId = "0199d000-0000-7000-8000-0000000000a1";
const closedForAgentA = "019b1000-0000-7000-8000-0000000000aa";
const closedForAgentB = "019b1000-0000-7000-8000-0000000000bb";
const refusedProvider = "019b1000-0000-7000-8000-0000000000cc";
const refusedWork = "0199e000-0000-7000-8000-000000000001";
const otherWork = "0199e000-0000-7000-8000-000000000002";

const city: CityRegion = {
  id: cityId,
  name: "Foz do Iguaçu",
  kind: "CITY",
  municipalityCode: null,
  countryCode: "BR",
  deleted: false,
  boundaryDigest: null,
};

const tokens: Readonly<Record<string, string>> = {
  "token-app-1": "app-1",
  "token-app-2": "app-2",
  "token-jarvix-runtime": "jarvix-runtime",
};

/** What each agent's history says: agent A closed one Provider, agent B another. */
function historyOf(scope: ProviderHistoryScope): readonly string[]
{
  if (scope.platformId === "app-1" && scope.agentId === "agent-a") return [closedForAgentA];
  if (scope.platformId === "app-1" && scope.agentId === "agent-b") return [closedForAgentB];
  return [];
}

interface SearchRecord
{
  readonly scope: ProviderHistoryScope;
  readonly avoided: readonly string[];
}

interface PreferenceRecord
{
  readonly scope: ProviderHistoryScope;
  readonly owner: ProviderCaseOwner;
  readonly providerId: string;
  readonly preference: "PREFER" | "AVOID" | null;
}

interface HistoryRead
{
  readonly groupId: string | null;
  readonly memberGroupIds: readonly string[];
}
const historyReads: HistoryRead[] = [];
interface ErasedRecord
{
  readonly kind: "PERSON" | "GROUP" | "AGENT" | "CUSTOMER";
  readonly scope: ProviderTenantScope;
  readonly id: string | null;
}

const searches: SearchRecord[] = [];
const neighborsSearched: ProviderSearchLocation["neighboringCities"][] = [];
const preferences: PreferenceRecord[] = [];
const erased: ErasedRecord[] = [];
const sizes: ToolResultSize[] = [];
let server: Server;
let url: URL;
let platformUrl: URL;

beforeAll(async () =>
{
  const catalog = { ...providerSearchResultFixture(), status: "COMPLETE" as const, reason: null };
  const history: IProviderHistoryRepository = {
    record: vi.fn(),
    erasePerson: (scope, id) =>
    {
      erased.push({ kind: "PERSON", scope, id });
      return Promise.resolve();
    },
    eraseGroup: (scope, id) =>
    {
      erased.push({ kind: "GROUP", scope, id });
      return Promise.resolve();
    },
    eraseAgent: (scope) =>
    {
      erased.push({ kind: "AGENT", scope, id: null });
      return Promise.resolve();
    },
    eraseTenant: (scope) =>
    {
      erased.push({ kind: "CUSTOMER", scope, id: null });
      return Promise.resolve();
    },
    setPreference: (scope, owner, providerId, preference) =>
    {
      preferences.push({ scope, owner, providerId, preference });
      return Promise.resolve();
    },
    preferences: () => Promise.resolve({ preferredProviderIds: [], avoidedProviderIds: [] }),
    read: (scope, _requester, _groupId, workReference) =>
      Promise.resolve({
        contributions: new Map(),
        anonymous: new Map(),
        closedProviderIds: historyOf(scope),
        // A refusal belongs to its work: only a search of that work reads it.
        refusedProviderIds: workReference === refusedWork ? [refusedProvider] : [],
      }),
  };
  let scope: ProviderHistoryScope = { platformId: "", tenantId: "customer-a", agentId: "" };
  const dependencies: ProviderSearchDependencies = {
    providers: {
      search: (_criteria, location, _limits, _timeout, signals) =>
      {
        neighborsSearched.push(location.neighboringCities);
        searches.push({ scope, avoided: signals?.avoidedProviderIds ?? [] });
        return Promise.resolve(catalog);
      },
      filterProviderDiscovery: (candidates) => Promise.resolve([...candidates]),
    },
    cities: {
      readRegions: () => Promise.resolve([city]),
      readBoundaries: () => Promise.resolve([]),
      classifyPoints: () => Promise.resolve([]),
      readNeighboringCities: () => Promise.resolve([{ id: neighborId, name: "Santa Terezinha" }]),
    },
    history: {
      ...history,
      read: (readScope, requester, groupId, workReference, memberGroupIds) =>
      {
        scope = readScope;
        historyReads.push({ groupId, memberGroupIds: memberGroupIds ?? [] });
        return history.read(readScope, requester, groupId, workReference, memberGroupIds);
      },
    },
    live: {
      places: {
        search: () =>
          Promise.resolve({
            status: "COMPLETE",
            observedAt: Date.now(),
            candidates: [],
            discardedOutsideCity: 0,
          }),
      },
      writer: { write: () => Promise.resolve([]) },
    },
    web: { read: () => Promise.resolve({ status: "COMPLETE", candidates: [], phonesCut: 0 }) },
    liveShare: { admit: () => Promise.resolve("ADMITTED") },
    cityLoads: { request: () => Promise.resolve() },
    logger: { info: () => undefined, warn: () => undefined },
  };
  const offers = new InMemoryNeighborsOffers();
  await offers.offer(
    { platformId: "app-1", tenantId: "customer-a", agentId: "agent-a" },
    neighborsWork,
    neighborsOfferMessage,
  );
  const tools = new ProviderTools(
    new ProviderSearch(dependencies),
    history,
    new ChannelVerificationRecorder({ read: () => Promise.resolve(null) }, dependencies.live.writer),
    offers,
    {
      searchLimits: { results: 10, bytes: 32768 },
      searchTimeoutMs: 5000,
    },
    { read: (providerId) => Promise.resolve(providerId === knownProvider.providerId ? knownProvider : null) },
  );
  server = providersMcpHttpServer({
    tools,
    log: (size) => sizes.push(size),
    verifyAccess: (token) =>
    {
      const platform = tokens[token];
      if (platform === undefined) return Promise.reject(new AccessRefused("signature"));
      return Promise.resolve(platform);
    },
    trustedPlatforms: new Set(["jarvix-runtime"]),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The server has no port");
  url = new URL(`http://127.0.0.1:${String(address.port)}/mcp`);
  platformUrl = new URL(`http://127.0.0.1:${String(address.port)}/mcp/platform`);
});

afterAll(async () =>
{
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function syntheticProvider(): Provider
{
  const provider = providerSearchResultFixture().hits[0]?.provider;
  if (provider === undefined) throw new Error("Synthetic Provider is unavailable");
  const origin = { system: "SYNTHETIC_REGISTRY", recordId: "synthetic-record" };
  return Provider.parse({
    ...provider.toJSON(),
    contactCandidates: [{ kind: "PHONE", value: "+5520999990001", origin }],
  });
}

const knownProvider = syntheticProvider();

const searchArguments = { cityRegionId: cityId, terms: ["encanador"] };

async function callSearch(headers: Record<string, string>): Promise<Record<string, unknown>>
{
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
  try
  {
    const result = await client.callTool({ name: "provider_search", arguments: searchArguments });
    if (result.isError === true) throw new Error("The search was refused");
    return z_record(result.structuredContent);
  }
  finally
  {
    await client.close();
  }
}

function z_record(value: unknown): Record<string, unknown>
{
  if (typeof value !== "object" || value === null || Array.isArray(value))
  {
    throw new Error("No structured result");
  }
  return Object.fromEntries(Object.entries(value));
}

async function status(headers: Record<string, string>): Promise<number>
{
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
    }),
  });
  return response.status;
}

const neighborsWork = "0199d000-0000-7000-8000-0000000000aa";
const neighborsOfferMessage = "0199d000-0000-7000-8000-0000000000b1";
const neighborsAnswerMessage = "0199d000-0000-7000-8000-0000000000b2";

const direct = {
  authorization: "Bearer token-app-1",
  "x-jarvix-platform": "app-1",
  "x-jarvix-tenant": "customer-a",
  "x-jarvix-agent": "agent-a",
  "x-jarvix-person": personId,
};
const viaRuntime = {
  authorization: "Bearer token-jarvix-runtime",
  "x-jarvix-platform": "app-1",
  "x-jarvix-tenant": "customer-a",
  "x-jarvix-agent": "agent-a",
  "x-jarvix-person": personId,
  "x-jarvix-run": "CASE",
};

it("reads the same data for a platform calling directly and for the Runtime calling for it, and logs each result's size", async () =>
{
  const first = await callSearch(direct);
  const second = await callSearch(viaRuntime);
  expect(second).toEqual(first);
  expect(searches.map(({ scope }) => scope)).toEqual([
    { platformId: "app-1", tenantId: "customer-a", agentId: "agent-a" },
    { platformId: "app-1", tenantId: "customer-a", agentId: "agent-a" },
  ]);
  expect(sizes.map(({ tool }) => tool)).toEqual(["provider_search", "provider_search"]);
  expect(sizes.every(({ bytes }) => bytes > 0)).toBe(true);
  expect(sizes[0]?.bytes).toBe(Buffer.byteLength(JSON.stringify(first)));
});

it("never returns another agent's history, and keys the history by platform and agent", async () =>
{
  searches.length = 0;
  await callSearch(direct);
  await callSearch({ ...direct, "x-jarvix-agent": "agent-b" });
  await callSearch({ ...direct, authorization: "Bearer token-app-2", "x-jarvix-platform": "app-2" });
  expect(searches.map(({ scope, avoided }) => [scope.platformId, scope.agentId, avoided])).toEqual([
    ["app-1", "agent-a", [closedForAgentA]],
    ["app-1", "agent-b", [closedForAgentB]],
    ["app-2", "agent-a", []],
  ]);
});

it("refuses a direct caller that names another platform with 403, a bad access with 401", async () =>
{
  expect(await status({ ...direct, "x-jarvix-platform": "app-2" })).toBe(403);
  expect(await status({ ...direct, authorization: "Bearer nobody" })).toBe(401);
  expect(await status({ "x-jarvix-tenant": "tenant-a" })).toBe(401);
  // A trusted caller that names no platform is a bad call, not a call for itself.
  expect(await status({ ...viaRuntime, "x-jarvix-platform": "" })).toBe(400);
});

it("refuses a header that is blank, missing or cannot be decoded with 400", async () =>
{
  expect(await status({ ...direct, "x-jarvix-agent": "" })).toBe(400);
  expect(await status({ ...direct, "x-jarvix-agent": "%E0%A4%A" })).toBe(400);
  // A call of the new kind needs the platform, the customer and the agent: the agent is never read as the customer.
  const { "x-jarvix-tenant": _customer, ...withoutCustomer } = direct;
  expect(await status(withoutCustomer)).toBe(400);
  // A call of the earlier kind names no customer, and the history is kept by customer: it is refused.
  const { "x-jarvix-platform": _platform, "x-jarvix-tenant": _tenant, "x-jarvix-agent": _agent, ...earlier } =
    direct;
  expect(await status({ ...earlier, "x-jarvix-tenant": "agent-a" })).toBe(400);
  expect(await status({ authorization: "Bearer token-app-1" })).toBe(400);
  expect(await status(direct)).toBe(200);
});

it("does not gate a tool by the run of the call", async () =>
{
  for (const run of ["CASE", "CONVERSATION", "SOMETHING-NEW"])
  {
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { ...viaRuntime, "x-jarvix-run": run } },
      }),
    );
    const { tools } = await client.listTools();
    expect(tools.map(({ name }) => name).sort()).toEqual([
      "provider_search",
      "set_provider_preference",
    ]);
    await client.close();
  }
});

it("offers the model includeNeighboringCities and no region id of neighbors, and the code reads the neighbors", async () =>
{
  neighborsSearched.length = 0;
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: direct } }));
  // The wider search comes from a run of the work woken by a message other than the one that offered the question.
  const broadenedClient = new Client({ name: "test", version: "0.0.0" });
  await broadenedClient.connect(
    new StreamableHTTPClientTransport(url, {
      requestInit: {
        headers: {
          ...viaRuntime,
          "x-jarvix-work": neighborsWork,
          "x-jarvix-message": neighborsAnswerMessage,
        },
      },
    }),
  );
  try
  {
    const search = (await client.listTools()).tools.find(({ name }) => name === "provider_search");
    const properties = Object.keys(search?.inputSchema.properties ?? {});
    expect(properties).toContain("includeNeighboringCities");
    expect(properties).not.toContain("neighboringCityRegionIds");
    const broadened = await broadenedClient.callTool({
      name: "provider_search",
      arguments: { ...searchArguments, includeNeighboringCities: true },
    });
    expect(broadened.isError).toBeFalsy();
    const local = await client.callTool({ name: "provider_search", arguments: searchArguments });
    expect(local.isError).toBeFalsy();
    // The search covered the neighbors the code read; the one made without the flag covered none.
    expect(neighborsSearched).toEqual([[{ regionId: neighborId, city: "Santa Terezinha" }], undefined]);
    const withIds = await client.callTool({
      name: "provider_search",
      arguments: { ...searchArguments, neighboringCityRegionIds: [neighborId] },
    });
    expect(withIds.isError).toBe(true);
  }
  finally
  {
    await broadenedClient.close();
    await client.close();
  }
});

async function setPreference(
  headers: Record<string, string>,
  input: Record<string, unknown>,
): Promise<boolean>
{
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
  try
  {
    const result = await client.callTool({ name: "set_provider_preference", arguments: input });
    return result.isError !== true;
  }
  finally
  {
    await client.close();
  }
}

it("refuses a Group preference in a call that names no Group, and never takes the Group from the model", async () =>
{
  preferences.length = 0;
  const providerId = "019b1000-0000-7000-8000-0000000000cc";
  expect(await setPreference(direct, { providerId, preference: "AVOID", target: "GROUP" })).toBe(false);
  // A Group the model names is not an input of the tool.
  expect(
    await setPreference(direct, { providerId, preference: "AVOID", target: "GROUP", groupId: "g-other" }),
  )
    .toBe(false);
  expect(preferences).toEqual([]);
});

it("lands a Group preference on the Group of the call only, and a person's on the person", async () =>
{
  preferences.length = 0;
  const providerId = "019b1000-0000-7000-8000-0000000000cc";
  const inGroup = { ...direct, "x-jarvix-group": "group-1" };
  expect(await setPreference(inGroup, { providerId, preference: "AVOID", target: "GROUP" })).toBe(true);
  expect(await setPreference(inGroup, { providerId, preference: "PREFER", target: "PERSON" })).toBe(true);
  expect(preferences).toEqual([
    {
      scope: { platformId: "app-1", tenantId: "customer-a", agentId: "agent-a" },
      owner: { kind: "GROUP", id: "group-1" },
      providerId,
      preference: "AVOID",
    },
    {
      scope: { platformId: "app-1", tenantId: "customer-a", agentId: "agent-a" },
      owner: { kind: "PERSON", id: personId },
      providerId,
      preference: "PREFER",
    },
  ]);
});

describe("a Group preference stated in private", () =>
{
  const providerId = "019b1000-0000-7000-8000-0000000000cc";
  const inPrivate = { ...direct, "x-jarvix-person-groups": "group-1,group-2" };

  it("lands on one of the person's Groups the call lists, from a private conversation", async () =>
  {
    preferences.length = 0;
    expect(
      await setPreference(inPrivate, {
        providerId,
        preference: "AVOID",
        target: "GROUP",
        groupId: "group-2",
      }),
    )
      .toBe(true);
    expect(preferences).toEqual([{
      scope: { platformId: "app-1", tenantId: "customer-a", agentId: "agent-a" },
      owner: { kind: "GROUP", id: "group-2" },
      providerId,
      preference: "AVOID",
    }]);
  });

  it("refuses a Group the person does not belong to, no Group named, and records nothing", async () =>
  {
    preferences.length = 0;
    expect(
      await setPreference(inPrivate, {
        providerId,
        preference: "AVOID",
        target: "GROUP",
        groupId: "group-9",
      }),
    )
      .toBe(false);
    expect(await setPreference(inPrivate, { providerId, preference: "AVOID", target: "GROUP" })).toBe(false);
    expect(
      await setPreference(direct, { providerId, preference: "AVOID", target: "GROUP", groupId: "group-1" }),
    )
      .toBe(false);
    expect(preferences).toEqual([]);
  });

  it("refuses a groupId with PERSON, and a Group other than the conversation's inside a Group", async () =>
  {
    preferences.length = 0;
    expect(
      await setPreference(inPrivate, {
        providerId,
        preference: "PREFER",
        target: "PERSON",
        groupId: "group-1",
      }),
    )
      .toBe(false);
    const inGroup = { ...inPrivate, "x-jarvix-group": "group-1" };
    expect(
      await setPreference(inGroup, { providerId, preference: "AVOID", target: "GROUP", groupId: "group-2" }),
    )
      .toBe(false);
    expect(
      await setPreference(inGroup, { providerId, preference: "AVOID", target: "GROUP", groupId: "group-1" }),
    )
      .toBe(true);
    expect(preferences.map((item) => item.owner)).toEqual([{ kind: "GROUP", id: "group-1" }]);
  });
});

it("refuses to record a Channel answer for a Provider the catalog does not hold, whatever the run of the call", async () =>
{
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(platformUrl, {
      requestInit: { headers: { ...direct, "x-jarvix-run": "SOMETHING-NEW" } },
    }),
  );
  const result = await client.callTool({
    name: "record_channel_verification",
    arguments: {
      providerId: "019b1000-0000-7000-8000-0000000000cc",
      address: "+5520900000901",
      result: "REGISTERED",
    },
  });
  expect(result.isError).toBe(true);
  await client.close();
});

it("leaves a Provider that refused a work out of that work's searches only, the work coming from the call's header", async () =>
{
  searches.length = 0;
  await callSearch({ ...viaRuntime, "x-jarvix-work": refusedWork });
  await callSearch({ ...viaRuntime, "x-jarvix-work": otherWork });
  await callSearch(viaRuntime);
  expect(searches.map(({ avoided }) => avoided.includes(refusedProvider))).toEqual([true, false, false]);
});

it("reads the history of the groups the call's x-jarvix-person-groups header names, beside the one x-jarvix-group names", async () =>
{
  historyReads.length = 0;
  await callSearch({ ...viaRuntime, "x-jarvix-person-groups": "group-a,group-b" });
  await callSearch({
    ...viaRuntime,
    "x-jarvix-group": "group-a",
    "x-jarvix-person-groups": "group-a,group-b",
  });
  await callSearch(viaRuntime);
  expect(historyReads).toEqual([
    { groupId: null, memberGroupIds: ["group-a", "group-b"] },
    { groupId: "group-a", memberGroupIds: ["group-a", "group-b"] },
    { groupId: null, memberGroupIds: [] },
  ]);
});

it("erases a person's and a group's history for the agent the platform call names, and no model is offered the tools", async () =>
{
  erased.length = 0;
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(platformUrl, { requestInit: { headers: direct } }),
  );
  try
  {
    const person = await client.callTool({ name: "erase_person", arguments: { personId: "person-9" } });
    const group = await client.callTool({ name: "erase_group", arguments: { groupId: "group-9" } });
    expect(person.isError).not.toBe(true);
    expect(group.isError).not.toBe(true);
  }
  finally
  {
    await client.close();
  }
  const scope = { platformId: "app-1", tenantId: "customer-a", agentId: "agent-a" };
  expect(erased).toEqual([
    { kind: "PERSON", scope, id: "person-9" },
    { kind: "GROUP", scope, id: "group-9" },
  ]);
  const model = new Client({ name: "test", version: "0.0.0" });
  await model.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: direct } }));
  try
  {
    await expect(model.callTool({ name: "erase_person", arguments: { personId: "person-9" } })).rejects
      .toMatchObject({ code: -32602 });
  }
  finally
  {
    await model.close();
  }
});

it("erases a customer for the platform and customer the platform call names, with or without an agent, repeats with no change, takes no input, and offers no model the tool", async () =>
{
  erased.length = 0;
  const { "x-jarvix-agent": _agent, ...whole } = direct;
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(platformUrl, { requestInit: { headers: direct } }),
  );
  const forTheWhole = new Client({ name: "test", version: "0.0.0" });
  await forTheWhole.connect(
    new StreamableHTTPClientTransport(platformUrl, { requestInit: { headers: whole } }),
  );
  try
  {
    expect((await client.callTool({ name: "erase_tenant", arguments: {} })).isError).not.toBe(true);
    expect((await client.callTool({ name: "erase_tenant", arguments: {} })).isError).not.toBe(true);
    expect((await client.callTool({ name: "erase_tenant", arguments: { tenantId: "customer-b" } })).isError)
      .toBe(true);
    // A call for the whole customer names no agent, and it erases the customer all the same.
    expect((await forTheWhole.callTool({ name: "erase_tenant", arguments: {} })).isError).not.toBe(true);
    // Every other platform tool is for one agent, and a call that names none cannot say which.
    expect((await forTheWhole.callTool({ name: "erase_agent", arguments: {} })).isError).toBe(true);
    expect((await forTheWhole.callTool({ name: "erase_person", arguments: { personId } })).isError).toBe(
      true,
    );
  }
  finally
  {
    await client.close();
    await forTheWhole.close();
  }
  const scope = { platformId: "app-1", tenantId: "customer-a" };
  expect(erased).toEqual([
    { kind: "CUSTOMER", scope, id: null },
    { kind: "CUSTOMER", scope, id: null },
    { kind: "CUSTOMER", scope, id: null },
  ]);
  // The model's path needs its agent, and a platform call that names no customer is refused on both.
  const { "x-jarvix-tenant": _customer, ...noCustomer } = whole;
  expect(await statusOf(url, whole)).toBe(400);
  expect(await statusOf(platformUrl, noCustomer)).toBe(400);
  const model = new Client({ name: "test", version: "0.0.0" });
  await model.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: direct } }));
  try
  {
    await expect(model.callTool({ name: "erase_tenant", arguments: {} })).rejects.toMatchObject({
      code: -32602,
    });
  }
  finally
  {
    await model.close();
  }
});

async function statusOf(at: URL, headers: Record<string, string>): Promise<number>
{
  const response = await fetch(at, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0" } },
    }),
  });
  await response.arrayBuffer();
  return response.status;
}

it("erases an agent for the platform and agent the platform call names, repeats with no change, takes no input, and offers no model the tool", async () =>
{
  erased.length = 0;
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(platformUrl, { requestInit: { headers: direct } }),
  );
  try
  {
    expect((await client.callTool({ name: "erase_agent", arguments: {} })).isError).not.toBe(true);
    expect((await client.callTool({ name: "erase_agent", arguments: {} })).isError).not.toBe(true);
    expect((await client.callTool({ name: "erase_agent", arguments: { agentId: "agent-b" } })).isError)
      .toBe(true);
  }
  finally
  {
    await client.close();
  }
  const scope = { platformId: "app-1", tenantId: "customer-a", agentId: "agent-a" };
  expect(erased).toEqual([{ kind: "AGENT", scope, id: null }, { kind: "AGENT", scope, id: null }]);
  const model = new Client({ name: "test", version: "0.0.0" });
  await model.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: direct } }));
  try
  {
    await expect(model.callTool({ name: "erase_agent", arguments: {} })).rejects.toMatchObject({
      code: -32602,
    });
  }
  finally
  {
    await model.close();
  }
});

async function toolsOn(path: URL, headers: Record<string, string>): Promise<string[]>
{
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(path, { requestInit: { headers } }));
  try
  {
    return (await client.listTools()).tools.map(({ name }) => name).sort();
  }
  finally
  {
    await client.close();
  }
}

it("offers the model only the model-facing tools at /mcp and the platform only its write tools at /mcp/platform", async () =>
{
  expect(await toolsOn(url, direct)).toEqual([
    "provider_search",
    "set_provider_preference",
  ]);
  expect(await toolsOn(platformUrl, direct)).toEqual([
    "erase_agent",
    "erase_group",
    "erase_person",
    "erase_tenant",
    "record_channel_verification",
    "record_work_contacts",
    "resolve_contact_reference",
  ]);
});

it("never gives the model the tool that writes the history of a customer's work", async () =>
{
  expect(await toolsOn(url, direct)).not.toContain("record_work_contacts");
  expect(await toolsOn(platformUrl, direct)).toContain("record_work_contacts");
});

it("serves the platform path with the same access check, calls its tools there, and refuses a model tool on it", async () =>
{
  expect(await status({ "x-jarvix-tenant": "tenant-a" })).toBe(401);
  const unauthenticated = await fetch(platformUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  expect(unauthenticated.status).toBe(401);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(platformUrl, { requestInit: { headers: direct } }),
  );
  try
  {
    const worked = await client.callTool({
      name: "record_work_contacts",
      arguments: {
        workReference: "0199e000-0000-7000-8000-000000000009",
        forPerson: "person-1",
        contacts: [{
          providerId: "019b1000-0000-7000-8000-0000000000cc",
          replied: false,
          firstReplyMinutes: null,
          selected: true,
          result: null,
          contactOutcome: null,
        }],
      },
    });
    expect(worked.isError).not.toBe(true);
    await expect(client.callTool({ name: "provider_search", arguments: searchArguments })).rejects
      .toMatchObject({ code: -32602 });
  }
  finally
  {
    await client.close();
  }
  const model = new Client({ name: "test", version: "0.0.0" });
  await model.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: direct } }));
  try
  {
    await expect(model.callTool({ name: "record_work_contacts", arguments: {} })).rejects.toMatchObject({
      code: -32602,
    });
  }
  finally
  {
    await model.close();
  }
});

/** A client of one era, with the headers of its caller. */
async function connectOf(
  era: "modern" | "legacy",
  headers: Record<string, string>,
  at: URL = url,
): Promise<Client>
{
  const client = new Client(
    { name: "test", version: "0.0.0" },
    era === "modern" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {},
  );
  await client.connect(new StreamableHTTPClientTransport(at, { requestInit: { headers } }));
  expect(client.getProtocolEra()).toBe(era);
  return client;
}

describe.each(["modern", "legacy"] as const)(
  "the providers server, for a %s client at the same address",
  (era) =>
  {
    it("lists the same tools on each path, each input closed to what it does not name", async () =>
    {
      for (
        const [at, names] of [
          [url, ["provider_search", "set_provider_preference"]],
          [platformUrl, [
            "erase_agent",
            "erase_group",
            "erase_person",
            "erase_tenant",
            "record_channel_verification",
            "record_work_contacts",
            "resolve_contact_reference",
          ]],
        ] as const
      )
      {
        const client = await connectOf(era, direct, at);
        try
        {
          const { tools } = await client.listTools();
          expect(tools.map((item) => item.name).sort()).toEqual(names);
          for (const item of tools) expect(item.inputSchema).toMatchObject({ additionalProperties: false });
        }
        finally
        {
          await client.close();
        }
      }
    });

    it("answers a search with the same result, and keeps the text of an error", async () =>
    {
      const client = await connectOf(era, direct);
      try
      {
        const found = await client.callTool({ name: "provider_search", arguments: searchArguments });
        expect(found.isError).toBeFalsy();
        expect(found.structuredContent).toBeDefined();
        const refused = await client.callTool({
          name: "provider_search",
          arguments: { ...searchArguments, neighboringCityRegionIds: [neighborId] },
        });
        expect(refused.isError).toBe(true);
        expect(JSON.stringify(refused.content)).not.toBe("[]");
      }
      finally
      {
        await client.close();
      }
    });

    it("refuses an unknown tool as invalid params", async () =>
    {
      const client = await connectOf(era, direct);
      try
      {
        await expect(client.callTool({ name: "no_such_tool", arguments: {} })).rejects.toMatchObject({
          code: -32602,
        });
      }
      finally
      {
        await client.close();
      }
    });

    it("refuses a call without access with 401", async () =>
    {
      await expect(connectOf(era, { "x-jarvix-tenant": "tenant-a" })).rejects.toMatchObject({ status: 401 });
    });
  },
);

describe("resolve_contact_reference", () =>
{
  async function resolve(headers: Record<string, string>, reference: string): Promise<unknown>
  {
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(new StreamableHTTPClientTransport(platformUrl, { requestInit: { headers } }));
    try
    {
      const result = await client.callTool({
        name: "resolve_contact_reference",
        arguments: { contactReference: reference },
      });
      return result.structuredContent;
    }
    finally
    {
      await client.close();
    }
  }

  it("resolves for the Runtime's trusted client, refuses a platform calling directly, and the model path does not offer it", async () =>
  {
    const reference = `provider:${knownProvider.providerId}`;
    expect(await resolve(viaRuntime, reference)).toEqual({
      status: "RESOLVED",
      name: "Synthetic cooling Retail",
      phone: "+5520999990001",
    });
    expect(await resolve(direct, reference)).toEqual({ status: "REFUSED", code: "NOT_TRUSTED" });
    expect(await toolsOn(url, viaRuntime)).not.toContain("resolve_contact_reference");
  });

  it("is refused with 401 when the access is revoked, before the tool runs", async () =>
  {
    const response = await fetch(platformUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...viaRuntime,
        authorization: "Bearer revoked-token",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "resolve_contact_reference", arguments: { contactReference: "provider:x" } },
      }),
    });
    expect(response.status).toBe(401);
  });
});
