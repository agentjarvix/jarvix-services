import { expect, it, vi } from "vitest";
import { providerSearchModelOutput } from "../src/application/providers/provider-model-output.ts";
import type {
  ProviderSearch,
  ProviderSearchModelOutput,
} from "../src/application/providers/provider-search.ts";
import {
  ProviderSearchToolInputSchema,
  type ProviderToolCaller,
} from "../src/application/providers/provider-tools-contract.ts";
import { ProviderTools } from "../src/application/providers/provider-tools.ts";
import { InMemoryNeighborsOffers } from "./support/in-memory-neighbors-offers.ts";

const work = "0199d000-0000-7000-8000-0000000000aa";
const firstMessage = "0199d000-0000-7000-8000-0000000000b1";
const secondMessage = "0199d000-0000-7000-8000-0000000000b2";
const cityRegionId = "0199d000-0000-7000-8000-000000000011";
const input = ProviderSearchToolInputSchema.parse({
  cityRegionId,
  terms: ["encanador"],
});
const wider = ProviderSearchToolInputSchema.parse({ ...input, includeNeighboringCities: true });

function caller(fields: Partial<ProviderToolCaller>): ProviderToolCaller
{
  return { platformId: "app", tenantId: "customer-a", agentId: "tenant", personId: "person-1", ...fields };
}

function setup(questionApplies: boolean)
{
  const search = vi.fn<ProviderSearch["search"]>().mockResolvedValue({
    ...providerSearchModelOutput({
      // A complete local search offers the question; one that is not complete does not.
      ...(questionApplies
        ? { status: "COMPLETE", reason: null }
        : { status: "LIMITED", reason: "BYTE_LIMIT" }),
      location: { regionId: cityRegionId, city: "Synthetic city" },
      hits: [],
    }),
  });
  const tools = new ProviderTools(
    { search },
    {
      setPreference: vi.fn(),
      record: vi.fn(),
      erasePerson: vi.fn(),
      eraseGroup: vi.fn(),
      eraseAgent: vi.fn(),
      eraseTenant: vi.fn(),
    },
    { record: vi.fn() },
    new InMemoryNeighborsOffers(),
    { searchLimits: { results: 5, bytes: 8192 }, searchTimeoutMs: 1000 },
    { read: () => Promise.resolve(null) },
  );
  const widened = (): boolean[] =>
    search.mock.calls.map(([request]) => request.place.includeNeighboringCities === true);
  return { tools, widened };
}

async function run(tools: ProviderTools, who: ProviderToolCaller, searched: typeof input): Promise<void>
{
  await tools.search(who, searched);
}

it("searches locally in the same run that asked the question", async () =>
{
  const { tools, widened } = setup(true);
  await run(tools, caller({ work, messageId: firstMessage }), input);
  await run(tools, caller({ work, messageId: firstMessage }), wider);
  expect(widened()).toEqual([false, false]);
});

it("searches wider in the next run, woken by another message of the person", async () =>
{
  const { tools, widened } = setup(true);
  await run(tools, caller({ work, messageId: firstMessage }), input);
  await run(tools, caller({ work, messageId: secondMessage }), wider);
  expect(widened()).toEqual([false, true]);
});

it("searches locally in a run no message woke, such as a timer's", async () =>
{
  const { tools, widened } = setup(true);
  await run(tools, caller({ work, messageId: firstMessage }), input);
  await run(tools, caller({ work }), wider);
  expect(widened()).toEqual([false, false]);
});

it("searches locally when the work's last search did not offer the question", async () =>
{
  const { tools, widened } = setup(false);
  await run(tools, caller({ work, messageId: firstMessage }), input);
  await run(tools, caller({ work, messageId: secondMessage }), wider);
  expect(widened()).toEqual([false, false]);
});

it("searches locally for a call that names no work, and for a work that was never searched", async () =>
{
  const { tools, widened } = setup(true);
  await run(tools, caller({ messageId: secondMessage }), wider);
  await run(tools, caller({ work, messageId: secondMessage }), wider);
  expect(widened()).toEqual([false, false]);
});

it("never refuses nor tells the model that the flag was dropped", async () =>
{
  const { tools } = setup(true);
  const output: ProviderSearchModelOutput = await tools.search(
    caller({ work, messageId: firstMessage }),
    wider,
  );
  expect(output.neighboringCitiesQuestionApplies).toBe(true);
});
