import type { RoutineOutcome } from "../../repositories/routine/i-routine-repository.ts";

/**
 * The outcome to record of a run, from the one it told. Everything is new in a first run, so one with a report changed and
 * one without did not do the job. Later, a change that no report tells is no change.
 */
export function outcomeToRecord(told: RoutineOutcome, hasReport: boolean, firstRun: boolean): RoutineOutcome
{
  if (told === "FAILED") return "FAILED";
  if (firstRun) return hasReport ? "CHANGED" : "FAILED";
  return hasReport ? told : "UNCHANGED";
}
