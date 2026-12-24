import { describe, expect, it } from "vitest";
import {
  providerAnonymousBalance,
  providerCaseHistoryScore,
  providerContactSummary,
} from "../src/application/provider/provider-ranking.ts";

describe("Provider Case history", () =>
{
  it("adds one for each resolved Case and each selection without an outcome, and takes one for each failure", () =>
  {
    expect(providerCaseHistoryScore([
      { outcome: { result: "RESOLVED" }, selected: false },
      { outcome: { result: "FAILED" }, selected: false },
      { selected: true },
      { selected: false },
    ])).toBe(1);
  });

  it("breaks a tie by the anonymous resolved and failed balance alone", () =>
  {
    expect(providerAnonymousBalance({ resolved: 4, failed: 1 })).toBe(3);
    expect(providerAnonymousBalance(undefined)).toBe(0);
  });

  it("adds one for each Case contact the Provider replied to and nothing for an unanswered one", () =>
  {
    expect(providerCaseHistoryScore([{ selected: false, contact: { replied: true, firstReplyMinutes: 12 } }]))
      .toBe(1);
    expect(providerCaseHistoryScore([{ selected: false, contact: { replied: false } }])).toBe(0);
    expect(providerCaseHistoryScore([])).toBe(0);
    expect(providerCaseHistoryScore([
      { outcome: { result: "FAILED" }, selected: false },
      { selected: false, contact: { replied: true, firstReplyMinutes: 3 } },
    ])).toBe(0);
  });

  it("adds the reply on top of the Case's own selection or outcome", () =>
  {
    expect(providerCaseHistoryScore([{ selected: true, contact: { replied: true, firstReplyMinutes: 5 } }]))
      .toBe(2);
    expect(providerCaseHistoryScore([{ selected: true, contact: { replied: false } }])).toBe(1);
    expect(providerCaseHistoryScore([
      { outcome: { result: "CANCELLED" }, selected: true, contact: { replied: false } },
    ])).toBe(0);
    expect(providerCaseHistoryScore([
      { outcome: { result: "FAILED" }, selected: true, contact: { replied: true, firstReplyMinutes: 5 } },
    ])).toBe(0);
  });

  it("sums how the Provider answered contacts for the model", () =>
  {
    const contacts = [
      { selected: false, contact: { replied: true, firstReplyMinutes: 30 } },
      { selected: false, contact: { replied: true, firstReplyMinutes: 5 } },
      { selected: false, contact: { replied: false } },
      { selected: false, contact: { replied: true, firstReplyMinutes: 90 } },
    ];
    expect(providerContactSummary(contacts)).toEqual({
      contacted: 4,
      replied: 3,
      medianFirstReplyMinutes: 30,
    });
    expect(providerContactSummary([{ selected: true }])).toBeUndefined();
  });
});
