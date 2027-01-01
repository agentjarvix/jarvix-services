import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { Routine } from "../../domain/entities/routine/routine.ts";
import type {
  IRoutineRepository,
  RoutineEntry,
  RoutineSaved,
  RoutineTerms,
} from "../../domain/repositories/routine/i-routine-repository.ts";
import { type PlatformCustomerCaller, scopeOf, withAgent } from "./customer-caller.ts";
import {
  given,
  localMoment,
  reminderRecurrence,
  ReminderRecurrenceInputSchema,
  type ReminderToolDependencies,
  zoneOf,
} from "./reminder-tools.ts";
import type { ReminderAudience } from "./reminders-audience.ts";
import { sized } from "./tool-result-size.ts";

/** What the routine tools need besides what every tool does. */
export interface RoutineToolDependencies extends ReminderToolDependencies
{
  readonly routines: IRoutineRepository;
  readonly maximumActiveRoutines: number;
}

const RoutineIdInputSchema = z.strictObject({
  routineId: z.uuid().describe("The id of the routine, as find_routines or save_routine gave it."),
});

const SaveRoutineInputSchema = z.strictObject({
  routineId: z.uuid().nullable().optional().describe("The routine to change; null for a new one."),
  name: z.string().trim().min(1).max(200).nullable().optional().describe(
    "A short name people recognise it by, such as \"Editais novos\". A new routine needs one.",
  ),
  instructions: z.string().trim().min(1).max(4000).nullable().optional().describe(
    "What to do at each run, in the person's own words and language, with every detail they gave, since a run knows only this and what the last one found. A new routine needs it.",
  ),
  time: z.iso.time({ precision: -1 }).nullable().optional().describe(
    "The local time it runs at, such as 14:00. A new routine needs it.",
  ),
  recurrence: ReminderRecurrenceInputSchema.nullable().optional().describe(
    "How it repeats, such as WEEKLY with weekdays [1] for every Monday. A new routine needs it.",
  ),
  startsOn: z.iso.date().nullable().optional().describe(
    "The local day it counts from, which sets the day of a monthly or yearly one, such as the next 5th for \"todo dia 5\"; null for today.",
  ),
  resultsInPrivate: z.boolean().nullable().optional().describe(
    "Only for a Group's routine: true when who created it asked for the results in private (\"manda no meu privado\"), false to send them to the Group again. null leaves it as it is; results go where the routine was asked for.",
  ),
});

const ModelRoutineSchema = z.strictObject({
  id: z.uuid(),
  name: z.string(),
  instructions: z.string(),
  /** "personal" for a person's own, "group" for a Group's. */
  owner: z.enum(["personal", "group"]),
  createdById: z.string().optional(),
  recurrence: Routine.schema.shape.recurrence,
  time: z.string(),
  nextRunAt: z.string().optional(),
  state: z.enum(["ACTIVE", "PAUSED", "ENDED"]),
  pausedBecause: z.enum(["ASKED", "FAILURES", "CREATOR_LEFT"]).optional(),
  running: z.boolean(),
  lastRunAt: z.string().optional(),
  lastOutcome: z.enum(["CHANGED", "UNCHANGED", "FAILED"]).optional(),
  resultsInPrivate: z.boolean(),
});
type ModelRoutine = z.infer<typeof ModelRoutineSchema>;

const SaveRoutineOutputSchema = z.strictObject({
  saved: z.boolean(),
  routine: ModelRoutineSchema.optional(),
  refused: z.string().optional(),
});
type SaveRoutineOutput = z.infer<typeof SaveRoutineOutputSchema>;

const FindRoutinesInputSchema = z.strictObject({});
const FindRoutinesOutputSchema = z.strictObject({
  routines: z.array(ModelRoutineSchema),
  refused: z.string().optional(),
});
const PauseRoutineOutputSchema = z.strictObject({ paused: z.boolean(), refused: z.string().optional() });
const RunRoutineNowOutputSchema = z.strictObject({ started: z.boolean(), refused: z.string().optional() });
const DeleteRoutineOutputSchema = z.strictObject({ deleted: z.boolean(), refused: z.string().optional() });

const RecordRoutineRunInputSchema = z.strictObject({
  routineId: z.uuid(),
  runId: z.uuid(),
  outcome: z.enum(["CHANGED", "UNCHANGED", "FAILED"]),
  hasReport: z.boolean().describe("Whether the run has something to send."),
  keepForNextTime: z.string().min(1).nullable().describe(
    "What the next run compares with, of which the first 4,000 characters are kept; null keeps what there is.",
  ),
});
const RecordRoutineRunOutputSchema = z.strictObject({
  recorded: z.boolean(),
  outcome: z.enum(["CHANGED", "UNCHANGED", "FAILED"]).nullable().describe(
    "The outcome recorded, by which to send its report or what else is due. Null when nothing was recorded.",
  ),
  paused: z.boolean().describe(
    "Whether this run's failure paused the routine, which a routine.changed notice tells.",
  ),
  runsAgain: z.boolean().describe(
    "Whether a next run is coming: not when the routine is paused, nor when its recurrence has ended.",
  ),
  firstRun: z.boolean().describe("Whether there was no earlier result."),
  name: z.string().nullable(),
  recipientId: z.string().nullable().describe(
    "Who the result goes to in private, as the routine is now; null for the Group.",
  ),
  groupId: z.string().nullable(),
});
const notRecorded: z.infer<typeof RecordRoutineRunOutputSchema> = {
  recorded: false,
  outcome: null,
  paused: false,
  runsAgain: false,
  firstRun: false,
  name: null,
  recipientId: null,
  groupId: null,
};

const noPersonRefusal =
  "Routines are kept for an identified person, in their own conversation or their group's.";
const unknownRoutineRefusal =
  "That id is not a routine of this person or group. Call find_routines and use its id.";
const neverRunsRefusal = "With that last day, the routine would never run. Give a later one, or none.";
const runningRefusal = "A run of this routine is already going on. Its result comes when it ends.";
const creatorLeftRefusal =
  "Who created this routine left the Group, so it cannot run. Resume it first, and it runs on behalf of the person speaking.";
const privateResultsRefusal =
  "In private, the results would reach only who created this routine, not the person speaking. Only who created it can ask for that.";

function modelRoutine({ routine, ...entry }: RoutineEntry): ModelRoutine
{
  return {
    id: routine.id,
    name: routine.name,
    instructions: routine.instructions,
    owner: routine.ownerKind === "GROUP" ? "group" : "personal",
    ...(routine.createdById === null ? {} : { createdById: routine.createdById }),
    recurrence: routine.recurrence,
    time: routine.runTime,
    ...(entry.nextRunAt === null ? {} : { nextRunAt: entry.nextRunAt }),
    state: entry.pauseReason !== null ? "PAUSED" : entry.nextRunAt === null ? "ENDED" : "ACTIVE",
    ...(entry.pauseReason === null ? {} : { pausedBecause: entry.pauseReason }),
    running: entry.running,
    ...(entry.lastRunAt === null ? {} : { lastRunAt: entry.lastRunAt }),
    ...(entry.lastOutcome === null ? {} : { lastOutcome: entry.lastOutcome }),
    resultsInPrivate: routine.resultsInPrivate,
  };
}

/** The tools of routines, for one call's person or group. */
export function registerRoutineTools(
  server: McpServer,
  audience: ReminderAudience | null,
  dependencies: RoutineToolDependencies,
): void
{
  const { routines, reminders, now, timeZone, log, maximumActiveRoutines } = dependencies;

  /** What a change is saved under, for a routine that runs on behalf of `createdById`. */
  async function termsFor(
    caller: ReminderAudience,
    createdById: string,
    toldById: string | null,
  ): Promise<RoutineTerms>
  {
    const known = await reminders.recipients(
      caller.scope,
      [{ id: createdById, kind: "PERSON" }],
      createdById,
      timeZone,
    );
    return {
      timeZone: zoneOf(known, createdById, timeZone),
      maximumActive: maximumActiveRoutines,
      now: now().toISOString(),
      toldById,
    };
  }

  /** Who the Group is told changed its routine: the caller, unless the Group sees it, in its own conversation. */
  function toldBy(caller: ReminderAudience, routine: Routine): string | null
  {
    return routine.ownerKind === "GROUP" && caller.owner.kind !== "GROUP" ? caller.actorId : null;
  }

  function answerOf(saved: RoutineSaved): SaveRoutineOutput
  {
    if (saved.status === "SAVED") return { saved: true, routine: modelRoutine(saved.entry) };
    return {
      saved: false,
      refused: saved.status === "NEVER_RUNS"
        ? neverRunsRefusal
        : `There are already ${
          String(maximumActiveRoutines)
        } active routines here, the most there can be. Offer to pause or delete one.`,
    };
  }

  server.registerTool("save_routine", {
    description:
      "Create a routine, or change one by its id: a piece of work Jarvix does by itself at a set time, again and again, sending the result, as in \"toda segunda às 14h pesquisa editais novos e manda aqui\". Use it when Jarvix is to do the work; when the person only wants to be reminded, use save_reminder. In a Group it is the Group's, and its results go to the Group. When changing one, give only what changes, and null for the rest.",
    inputSchema: SaveRoutineInputSchema,
    outputSchema: SaveRoutineOutputSchema,
  }, (input) =>
    sized(log, "save_routine", async () =>
    {
      if (audience === null) return { saved: false, refused: noPersonRefusal };
      const routineId = given(input.routineId);
      const previous = routineId === undefined
        ? null
        : await routines.read(audience.scope, audience.owners, routineId);
      if (routineId !== undefined && previous === null)
      {
        return { saved: false, refused: unknownRoutineRefusal };
      }
      const before = previous?.routine;
      const createdById = before === undefined ? audience.actorId : before.createdById;
      const terms = await termsFor(
        audience,
        createdById ?? audience.actorId,
        before === undefined ? null : toldBy(audience, before),
      );
      const name = given(input.name) ?? before?.name;
      const instructions = given(input.instructions) ?? before?.instructions;
      const runTime = given(input.time) ?? before?.runTime;
      const recurrenceInput = given(input.recurrence);
      const recurrence = recurrenceInput === undefined
        ? before?.recurrence
        : reminderRecurrence(recurrenceInput);
      if (
        name === undefined || instructions === undefined || runTime === undefined || recurrence === undefined
      )
      {
        return {
          saved: false,
          refused: "A new routine needs a name, instructions, a time and a recurrence.",
        };
      }
      const ownerKind = before?.ownerKind ?? audience.owner.kind;
      if (input.resultsInPrivate === true && ownerKind === "GROUP" && createdById !== audience.actorId)
      {
        return { saved: false, refused: privateResultsRefusal };
      }
      const content = {
        name,
        instructions,
        runTime,
        recurrence,
        startsOn: given(input.startsOn) ?? before?.startsOn
          ?? localMoment(now(), terms.timeZone).slice(0, 10),
        resultsInPrivate: ownerKind === "GROUP"
          && (given(input.resultsInPrivate) ?? before?.resultsInPrivate ?? false),
      };
      let candidate: Routine;
      try
      {
        candidate = before === undefined
          ? Routine.create(audience.owner.id, audience.owner.kind, content, audience.actorId)
          : before.edit(content);
      }
      catch (error)
      {
        if (!(error instanceof z.ZodError)) throw error;
        return { saved: false, refused: error.issues.map((issue) => issue.message).join(" ") };
      }
      return answerOf(await routines.save(audience.scope, candidate, terms));
    }));

  server.registerTool("find_routines", {
    description:
      "The routines of this person, or of this Group, with when each runs next, whether it is paused and why, and how its last run went.",
    inputSchema: FindRoutinesInputSchema,
    outputSchema: FindRoutinesOutputSchema,
  }, () =>
    sized(log, "find_routines", async () =>
    {
      if (audience === null) return { routines: [], refused: noPersonRefusal };
      return { routines: (await routines.find(audience.scope, audience.owners)).map(modelRoutine) };
    }));

  server.registerTool("pause_routine", {
    description:
      "Pause a routine: it stops running until someone resumes it. Any member may pause a Group's.",
    inputSchema: RoutineIdInputSchema,
    outputSchema: PauseRoutineOutputSchema,
  }, (input) =>
    sized(log, "pause_routine", async () =>
    {
      if (audience === null) return { paused: false, refused: noPersonRefusal };
      const entry = await routines.read(audience.scope, audience.owners, input.routineId);
      if (entry === null) return { paused: false, refused: unknownRoutineRefusal };
      await routines.pause(
        audience.scope,
        input.routineId,
        now().toISOString(),
        toldBy(audience, entry.routine),
      );
      return { paused: true };
    }));

  server.registerTool("resume_routine", {
    description:
      "Resume a paused routine: it runs again from its next time. One paused because who created it left the Group runs on behalf of the person speaking from then on.",
    inputSchema: RoutineIdInputSchema,
    outputSchema: SaveRoutineOutputSchema,
  }, (input) =>
    sized(log, "resume_routine", async () =>
    {
      if (audience === null) return { saved: false, refused: noPersonRefusal };
      const entry = await routines.read(audience.scope, audience.owners, input.routineId);
      if (entry === null) return { saved: false, refused: unknownRoutineRefusal };
      if (entry.pauseReason === null) return { saved: true, routine: modelRoutine(entry) };
      const createdById = entry.pauseReason === "CREATOR_LEFT"
        ? audience.actorId
        : entry.routine.createdById ?? audience.actorId;
      const terms = await termsFor(audience, createdById, toldBy(audience, entry.routine));
      return answerOf(await routines.resume(audience.scope, input.routineId, createdById, terms));
    }));

  server.registerTool("run_routine_now", {
    description:
      "Run a routine once now, when the person asks for it before its time. Its schedule stays, and the result is sent when the work ends, so do not do that work in this conversation too.",
    inputSchema: RoutineIdInputSchema,
    outputSchema: RunRoutineNowOutputSchema,
  }, (input) =>
    sized(log, "run_routine_now", async () =>
    {
      if (audience === null) return { started: false, refused: noPersonRefusal };
      const entry = await routines.read(audience.scope, audience.owners, input.routineId);
      if (entry === null) return { started: false, refused: unknownRoutineRefusal };
      if (entry.pauseReason === "CREATOR_LEFT") return { started: false, refused: creatorLeftRefusal };
      return await routines.runNow(audience.scope, input.routineId, now().toISOString())
        ? { started: true }
        : { started: false, refused: runningRefusal };
    }));

  server.registerTool("delete_routine", {
    description: "Delete a routine for good, with what it kept. Any member may delete a Group's.",
    inputSchema: RoutineIdInputSchema,
    outputSchema: DeleteRoutineOutputSchema,
  }, (input) =>
    sized(log, "delete_routine", async () =>
    {
      if (audience === null) return { deleted: false, refused: noPersonRefusal };
      const entry = await routines.read(audience.scope, audience.owners, input.routineId);
      if (entry === null) return { deleted: false, refused: unknownRoutineRefusal };
      await routines.delete(
        audience.scope,
        input.routineId,
        now().toISOString(),
        toldBy(audience, entry.routine),
      );
      return { deleted: true };
    }));
}

/** The tool only the platform calls, at /mcp/platform, when the work of a run ends. */
export function registerPlatformRoutineTools(
  server: McpServer,
  caller: PlatformCustomerCaller,
  dependencies: RoutineToolDependencies,
): void
{
  const { routines, now, log } = dependencies;

  server.registerTool("record_routine_run", {
    description:
      "Tell what came of a run of a routine, by the ids its routine.due notice gave: CHANGED or UNCHANGED since the last run, or FAILED. A first run is recorded as CHANGED with a report and as FAILED without one; a later one told as CHANGED with no report, as UNCHANGED. The third failure in a row pauses the routine, which a routine.changed notice tells. A run already told of, given up, or of a deleted routine is not recorded, and repeating a call changes nothing.",
    inputSchema: RecordRoutineRunInputSchema,
    outputSchema: RecordRoutineRunOutputSchema,
  }, (input) =>
    sized(log, "record_routine_run", async () =>
    {
      const recorded = await routines.recordRun(scopeOf(withAgent(caller)), input, now().toISOString());
      return recorded === null ? notRecorded : { recorded: true, ...recorded };
    }));
}
