import { expect, it, vi } from "vitest";
import { RecordWorkContactsToolInputSchema } from "../src/application/providers/provider-tools-contract.ts";
import { ProviderTools } from "../src/application/providers/provider-tools.ts";
import type {
  IProviderHistoryRepository,
  ProviderHistoryEntry,
} from "../src/domain/repositories/provider/i-provider-history-repository.ts";

const work = "0199e000-0000-7000-8000-000000000001";
const first = "019b1000-0000-7000-8000-0000000000a1";
const second = "019b1000-0000-7000-8000-0000000000a2";
const caller = { platformId: "app", tenantId: "customer-a", agentId: "tenant", personId: "person-1" };

function contact(providerId: string, fields: Partial<Record<string, unknown>> = {})
{
  return {
    providerId,
    replied: false,
    firstReplyMinutes: null,
    selected: false,
    result: null,
    contactOutcome: null,
    ...fields,
  };
}

function tools()
{
  const record = vi.fn<IProviderHistoryRepository["record"]>().mockResolvedValue();
  const instance = new ProviderTools(
    { search: vi.fn() },
    {
      setPreference: vi.fn(),
      record,
      erasePerson: vi.fn(),
      eraseGroup: vi.fn(),
      eraseAgent: vi.fn(),
      eraseTenant: vi.fn(),
    },
    { record: vi.fn() },
    { read: vi.fn(), offer: vi.fn(), clear: vi.fn() },
    { searchLimits: { results: 5, bytes: 8192 }, searchTimeoutMs: 1000 },
    { read: () => Promise.resolve(null) },
  );
  return { instance, record };
}

it("records each contact of a closed work on the person's history, the chosen one with its result", async () =>
{
  const { instance, record } = tools();
  const input = RecordWorkContactsToolInputSchema.parse({
    workReference: work,
    forPerson: "person-1",
    contacts: [
      contact(first, { replied: true, firstReplyMinutes: 7, selected: true, result: "RESOLVED" }),
      contact(second),
    ],
  });
  await expect(instance.recordWorkContacts(caller, input)).resolves.toEqual({
    workReference: work,
    contacts: 2,
  });
  const entries = record.mock.calls.map((
    [scope, entry],
  ): [string, ProviderHistoryEntry] => [scope.agentId, entry]);
  expect(entries).toEqual([
    ["tenant", {
      caseReference: work,
      providerId: first,
      owner: { kind: "PERSON", id: "person-1" },
      selected: true,
      result: "RESOLVED",
      contact: { replied: true, firstReplyMinutes: 7 },
    }],
    ["tenant", {
      caseReference: work,
      providerId: second,
      owner: { kind: "PERSON", id: "person-1" },
      selected: false,
      contact: { replied: false },
    }],
  ]);
});

it("keys a group's work to the group, and the platform and agent come from the caller", async () =>
{
  const { instance, record } = tools();
  await instance.recordWorkContacts(
    { ...caller, platformId: "caller-app", tenantId: "customer-a", agentId: "caller-tenant" },
    RecordWorkContactsToolInputSchema.parse({
      workReference: work,
      forGroup: "group-1",
      contacts: [contact(first, { contactOutcome: "WRONG_NUMBER", replied: true, firstReplyMinutes: 0 })],
    }),
  );
  const [scope, entry] = record.mock.calls[0] ?? [];
  expect(scope).toEqual({ platformId: "caller-app", tenantId: "customer-a", agentId: "caller-tenant" });
  expect(entry?.owner).toEqual({ kind: "GROUP", id: "group-1" });
  expect(entry?.contactOutcome).toBe("WRONG_NUMBER");
});

it("sends only the facts it has: a call with fewer facts names no result and no minutes to erase", async () =>
{
  const { instance, record } = tools();
  await instance.recordWorkContacts(
    caller,
    RecordWorkContactsToolInputSchema.parse({
      workReference: work,
      forPerson: "person-1",
      contacts: [contact(first)],
    }),
  );
  const [, entry] = record.mock.calls[0] ?? [];
  expect(entry).not.toHaveProperty("result");
  expect(entry?.contact).toEqual({ replied: false });
  expect(entry).not.toHaveProperty("contactOutcome");
});

it("refuses the shapes the platform must not send", () =>
{
  const base = { workReference: work, forPerson: "person-1", contacts: [contact(first)] };
  const refused: readonly unknown[] = [
    { ...base, forGroup: "group-1" },
    { workReference: work, contacts: [contact(first)] },
    { ...base, workReference: "not-a-uuid" },
    { ...base, contacts: [] },
    { ...base, contacts: [contact(first, { replied: false, firstReplyMinutes: 3 })] },
    { ...base, contacts: [contact(first, { replied: true, firstReplyMinutes: null })] },
    { ...base, contacts: [contact(first, { selected: false, result: "RESOLVED" })] },
    { ...base, contacts: [contact(first, { contactOutcome: "WRONG_PERSON" })] },
    { ...base, contacts: [contact(first), contact(first)] },
    { ...base, platformId: "other" },
  ];
  for (const input of refused)
  {
    expect(RecordWorkContactsToolInputSchema.safeParse(input).success, JSON.stringify(input)).toBe(false);
  }
  expect(RecordWorkContactsToolInputSchema.safeParse(base).success).toBe(true);
  // Chosen while the work is open, the result coming only when it closes.
  for (const chosen of [
    contact(first, { selected: true }),
    contact(first, { selected: true, result: "RESOLVED" }),
  ])
  {
    expect(RecordWorkContactsToolInputSchema.safeParse({ ...base, contacts: [chosen] }).success).toBe(true);
  }
});
