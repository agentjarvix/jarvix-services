import { expect, it } from "vitest";
import { ReminderRecipientInputSchema } from "../src/infrastructure/mcp/reminder-tools.ts";

it("takes a telephone in international format or a reference, and exactly one of them", () =>
{
  expect(ReminderRecipientInputSchema.safeParse({ address: "+5511999990000", personReference: null }).success)
    .toBe(true);
  expect(ReminderRecipientInputSchema.safeParse({ address: null, personReference: "person:heitor" }).success)
    .toBe(true);
  expect(ReminderRecipientInputSchema.safeParse({ address: "+5511999990000" }).success).toBe(true);
  expect(ReminderRecipientInputSchema.safeParse({ address: null, personReference: null }).success).toBe(
    false,
  );
  expect(
    ReminderRecipientInputSchema.safeParse({ address: "+5511999990000", personReference: "person:heitor" })
      .success,
  )
    .toBe(false);
});

it("refuses a telephone that is not in international format, an empty reference and any other field", () =>
{
  expect(ReminderRecipientInputSchema.safeParse({ address: "11999990000" }).success).toBe(false);
  expect(ReminderRecipientInputSchema.safeParse({ address: "+55 11 99999-0000" }).success).toBe(false);
  expect(ReminderRecipientInputSchema.safeParse({ personReference: "" }).success).toBe(false);
  expect(ReminderRecipientInputSchema.safeParse({ personReference: "x".repeat(201) }).success).toBe(false);
  expect(ReminderRecipientInputSchema.safeParse({ address: "+5511999990000", accountId: "a" }).success).toBe(
    false,
  );
});
