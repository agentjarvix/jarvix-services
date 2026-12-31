import { expect, it } from "vitest";
import { outcomeToRecord } from "../src/domain/services/routine/routine-run-outcome.ts";

it.each(
  [
    { told: "UNCHANGED", hasReport: true, firstRun: true, recorded: "CHANGED" },
    { told: "CHANGED", hasReport: true, firstRun: true, recorded: "CHANGED" },
    { told: "UNCHANGED", hasReport: false, firstRun: true, recorded: "FAILED" },
    { told: "CHANGED", hasReport: false, firstRun: true, recorded: "FAILED" },
    { told: "CHANGED", hasReport: true, firstRun: false, recorded: "CHANGED" },
    { told: "CHANGED", hasReport: false, firstRun: false, recorded: "UNCHANGED" },
    { told: "UNCHANGED", hasReport: false, firstRun: false, recorded: "UNCHANGED" },
    { told: "UNCHANGED", hasReport: true, firstRun: false, recorded: "UNCHANGED" },
    { told: "FAILED", hasReport: true, firstRun: true, recorded: "FAILED" },
    { told: "FAILED", hasReport: true, firstRun: false, recorded: "FAILED" },
  ] as const,
)(
  "records $recorded for a run told as $told, with a report: $hasReport, the first one: $firstRun",
  ({ told, hasReport, firstRun, recorded }) =>
  {
    expect(outcomeToRecord(told, hasReport, firstRun)).toBe(recorded);
  },
);
