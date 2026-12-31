import type { Routine } from "../../entities/routine/routine.ts";
import type { ReminderOwner, ReminderScope } from "../reminder/i-reminder-repository.ts";

export type RoutinePauseReason = "ASKED" | "FAILURES" | "CREATOR_LEFT";
export type RoutineOutcome = "CHANGED" | "UNCHANGED" | "FAILED";

/** A routine with where its schedule is. */
export interface RoutineEntry
{
  readonly routine: Routine;
  /** The zone its day and time are read in: the latest known of who created it. */
  readonly timeZone: string;
  /** The next run as a local date and time, such as 2027-01-04T14:00; null while paused, or once it ended. */
  readonly nextRunAt: string | null;
  /** Null while it is not paused. */
  readonly pauseReason: RoutinePauseReason | null;
  readonly running: boolean;
  /** When the last run ended, as a local date and time, and what came of it. */
  readonly lastRunAt: string | null;
  readonly lastOutcome: RoutineOutcome | null;
}

/** What a routine is saved or resumed under. */
export interface RoutineTerms
{
  /** The zone of who it runs on behalf of. */
  readonly timeZone: string;
  /** How many its owner may have active. */
  readonly maximumActive: number;
  readonly now: string;
  /** The member whose change the Group is told of; null when nobody has to be told. */
  readonly toldById: string | null;
}

/** The saved routine, or why it was not: its owner has the most it may have active, or it would never run. */
export type RoutineSaved = SavedRoutine | RefusedRoutine;

export interface SavedRoutine
{
  readonly status: "SAVED";
  readonly entry: RoutineEntry;
}

export interface RefusedRoutine
{
  readonly status: "MAXIMUM_ACTIVE" | "NEVER_RUNS";
}

/** What came of a run, as the application tells it. */
export interface RoutineRunResult
{
  readonly routineId: string;
  readonly runId: string;
  readonly outcome: RoutineOutcome;
  /** Whether the run has something to send. */
  readonly hasReport: boolean;
  /** What the next run compares with; null keeps what there is. */
  readonly keepForNextTime: string | null;
}

/** What was recorded of a run, and what telling of it needs, as the routine is when the run ends. */
export interface RoutineRunRecorded
{
  /** The outcome kept, which a first run or one with no report can make another than the one told. */
  readonly outcome: RoutineOutcome;
  /** Whether this run's failure paused the routine. One that was already paused is false. */
  readonly paused: boolean;
  /** Whether a next run is coming: not when the routine is paused, nor when its recurrence has ended. */
  readonly runsAgain: boolean;
  /** Whether there was no earlier result, for where its results go now. */
  readonly firstRun: boolean;
  readonly name: string;
  /** Who its result is for in private; null when it is for the Group. */
  readonly recipientId: string | null;
  readonly groupId: string | null;
}

/** The routines of the people and Groups of an application's tenants. The sweep of the Reminders opens their runs. */
export interface IRoutineRepository
{
  /** Create or change a routine. Changing one that is paused leaves it paused. */
  save(scope: ReminderScope, routine: Routine, terms: RoutineTerms): Promise<RoutineSaved>;
  /** The owners' routines, those that run next first. */
  find(scope: ReminderScope, owners: readonly ReminderOwner[]): Promise<readonly RoutineEntry[]>;
  read(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    routineId: string,
  ): Promise<RoutineEntry | null>;
  /** Pause it because someone asked. A run going on ends by itself. */
  pause(scope: ReminderScope, routineId: string, now: string, toldById: string | null): Promise<void>;
  /** Run it again from its next time, on behalf of `createdById`. */
  resume(
    scope: ReminderScope,
    routineId: string,
    createdById: string,
    terms: RoutineTerms,
  ): Promise<RoutineSaved>;
  /** Open a run now, apart from its schedule; false when one is going on. */
  runNow(scope: ReminderScope, routineId: string, now: string): Promise<boolean>;
  delete(scope: ReminderScope, routineId: string, now: string, toldById: string | null): Promise<void>;
  /** Null when that run is not the one going on: already told, given up, or its routine deleted. */
  recordRun(scope: ReminderScope, result: RoutineRunResult, now: string): Promise<RoutineRunRecorded | null>;
}
