import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { Reminder } from "../../domain/entities/reminder/reminder.ts";
import type {
  IReminderRepository,
  ReminderEntry,
  ReminderRecipient,
  ReminderScope,
} from "../../domain/repositories/reminder/i-reminder-repository.ts";
import { type PlatformCustomerCaller, scopeOf, withAgent } from "./customer-caller.ts";
import {
  type ReminderAudience,
  type ReminderGroupAudience,
  reminderPlatformAudience,
} from "./reminders-audience.ts";
import { type ResultLog, sized } from "./tool-result-size.ts";

/** A query returns at most this many Reminders. */
const maximumFoundReminders = 50;

/** The soonest and the latest that an insisting Reminder may be repeated, counted from now, in minutes. */
const soonestRepetitionMinutes = 15;
const latestRepetitionMinutes = 7 * 24 * 60;

/** What a tool needs besides the caller: the store, the clock, the time zone and where results are logged. */
export interface ReminderToolDependencies
{
  readonly reminders: IReminderRepository;
  readonly now: () => Date;
  /** The time zone of a person's local dates and times, as the platform did not give one. */
  readonly timeZone: string;
  readonly log: ResultLog;
}

const ReminderMomentAlertInputSchema = z.strictObject({
  kind: z.enum(["AT", "BEFORE_DUE"]).describe(
    "AT alerts at a local date and time; BEFORE_DUE alerts a number of minutes before the due date and time.",
  ),
  at: z.iso.datetime({ local: true, precision: -1 }).nullable().optional().describe(
    "For AT: the local date and time in the person's timezone, such as 2026-12-25T09:00. null for BEFORE_DUE.",
  ),
  offsetMinutes: z.int().nonnegative().nullable().optional().describe(
    "For BEFORE_DUE: how many minutes before the due date and time, such as 1440 for one day before; with no due time it fires at 9:00 on that day. null for AT.",
  ),
  insistUntilConfirmed: z.boolean().nullable().optional().describe(
    "true only when the person asked Jarvix to insist until they confirm.",
  ),
});

const ReminderTalkAlertInputSchema = z.strictObject({
  kind: z.literal("WHEN_TALKING").describe(
    "Alerts the person the next time they talk with someone, as in \"quando eu falar com o Carlos\".",
  ),
  targetReference: z.string().min(1).max(200).nullable().optional().describe(
    "The reference the contact search gave for whom they will talk with, as it gave it. Use it instead of targetPersonId and targetProviderId.",
  ),
  targetPersonId: z.string().min(1).max(200).nullable().optional().describe(
    "The id of the person they will talk with; exactly one of targetReference, targetPersonId and targetProviderId.",
  ),
  targetProviderId: z.string().min(1).max(200).nullable().optional().describe(
    "The id of the provider they will talk with.",
  ),
  targetName: z.string().trim().min(1).describe("The name of whom they will talk with."),
});

const ReminderAlertInputSchema = z.union([ReminderMomentAlertInputSchema, ReminderTalkAlertInputSchema]);

export const ReminderRecurrenceInputSchema = z.strictObject({
  frequency: z.enum(["DAILY", "WEEKLY", "MONTHLY", "YEARLY"]),
  interval: z.int().min(1).max(999_999_999).describe(
    "Every how many days, weeks, months or years, such as 6 with MONTHLY for every six months.",
  ),
  weekdays: z.array(z.int().min(1).max(7)).min(1).nullable().optional().describe(
    "For WEEKLY only: the weekdays, 1 Monday to 7 Sunday; null for every other frequency or the due date's weekday.",
  ),
  until: z.iso.date().nullable().optional().describe(
    "The last local day it may repeat on; null when it has no end.",
  ),
});

/** The fields of a Reminder that save_reminder can remove. */
const clearableReminderFields = [
  "notes",
  "section",
  "priority",
  "parent",
  "dueDate",
  "dueTime",
  "alerts",
  "recurrence",
  "links",
  "tags",
  "assignee",
] as const;
type ClearableReminderField = (typeof clearableReminderFields)[number];

/** Whom a Reminder writes to when it is not for the person or their group: exactly one of the two forms. */
export const ReminderRecipientInputSchema = z.strictObject({
  address: z.string().regex(/^\+[0-9]{8,15}$/).nullable().optional().describe(
    "A telephone in international format, such as +5520999990000.",
  ),
  personReference: z.string().min(1).max(200).nullable().optional().describe(
    "The reference of someone the platform already knows, as find_contacts gave it.",
  ),
}).refine(
  (recipient) => ((recipient.address ?? null) !== null) !== ((recipient.personReference ?? null) !== null),
  { error: "Give exactly one of address and personReference, and null for the other." },
).describe("Whom Jarvix writes to: exactly one of address or personReference, and null for the other.");
type ReminderRecipientInput = z.infer<typeof ReminderRecipientInputSchema>;

/** What is kept of a recipient the model gave: only the form that was given. */
function keptRecipient(
  recipient: ReminderRecipientInput | null | undefined,
): Reminder["recipient"] | undefined
{
  if (recipient === null || recipient === undefined) return undefined;
  const address = recipient.address ?? null;
  return address === null ? { personReference: recipient.personReference ?? null } : { address };
}

export const SaveReminderInputSchema = z.strictObject({
  reminderId: z.uuid().nullable().optional().describe(
    "The id of a Reminder from find_reminders or save_reminder results, to change it; null to create a Reminder. A proposal changed by its id stays a proposal.",
  ),
  listId: z.uuid().nullable().optional().describe(
    "The id of the list, from find_reminders results or the lists resource; null when newListName names a new list or the Reminder keeps its list.",
  ),
  newListName: z.string().trim().min(1).nullable().optional().describe(
    "The name of a new list, in the person's language, only when no list fits; null otherwise.",
  ),
  title: z.string().trim().min(1).nullable().optional().describe(
    "What to do, buy or remember; required for a new Reminder. Null with newListName to create only the list.",
  ),
  notes: z.string().trim().min(1).nullable().optional().describe(
    "What is known about the Reminder, such as details the person sent for it. On a change, send the whole text it should have now: the old text with the new detail added, or with a corrected detail replaced. Null clears it.",
  ),
  section: z.string().trim().min(1).nullable().optional().describe(
    "A section of the list, such as \"Feira\".",
  ),
  links: z.array(z.string().trim().min(1)).nullable().optional(),
  tags: z.array(z.string().trim().min(1)).nullable().optional(),
  priority: z.enum(["LOW", "MEDIUM", "HIGH"]).nullable().optional(),
  flagged: z.boolean().nullable().optional(),
  parentId: z.uuid().nullable().optional().describe(
    "The id of the Reminder this one is a subtask of, on the same list.",
  ),
  dueDate: z.iso.date().nullable().optional().describe("The local due date, such as 2026-12-25."),
  dueTime: z.iso.time({ precision: -1 }).nullable().optional().describe("The local due time, such as 09:00."),
  alerts: z.array(ReminderAlertInputSchema).nullable().optional().describe(
    "Every alert of the Reminder; a timed reminder alerts at its time. Given, it replaces the Reminder's alerts; null keeps them.",
  ),
  recurrence: ReminderRecurrenceInputSchema.nullable().optional().describe(
    "How the Reminder repeats, from its due date; null keeps it as it is.",
  ),
  dailySummary: z.boolean().nullable().optional().describe(
    "true for the person's requested summary of each day's Reminders: a DAILY Reminder alerting at the requested time.",
  ),
  assigneeId: z.string().min(1).max(200).nullable().optional().describe(
    "The id of the member of the list's group the Reminder is assigned to, whom its alert in the group then names; null keeps its assignee.",
  ),
  alertsInPrivate: z.boolean().nullable().optional().describe(
    "Only for a Reminder on a group's list, and only when someone asks to change where it is reminded: true for \"manda no meu privado\", so its alerts go in private to its assignee, or to who created it when it has none; false for \"manda no grupo\", so they go in the group again. Null keeps it as it is; a new one is reminded in the group.",
  ),
  recipient: ReminderRecipientInputSchema.nullable().optional().describe(
    "Whom Jarvix writes to at the Reminder's alert when it is not the person or their group; null when the Reminder is for the person or their group.",
  ),
  clear: z.array(z.enum(clearableReminderFields)).nullable().optional().describe(
    "Fields the person asked to remove from the Reminder, such as dueDate for \"esse não tem mais data\", or recurrence with alerts together when they ask to stop being reminded of a recurring one; null removes nothing.",
  ),
});
export type SaveReminderInput = z.infer<typeof SaveReminderInputSchema>;

/** What was heard of a task: what save_reminder takes, without what only a request to Jarvix asks for. */
const ProposeReminderInputSchema = SaveReminderInputSchema.pick({
  listId: true,
  newListName: true,
  title: true,
  notes: true,
  section: true,
  dueDate: true,
  dueTime: true,
  alerts: true,
  recurrence: true,
  assigneeId: true,
}).extend({
  reminderId: z.uuid().nullable().optional().describe(
    "The id of a proposal, from the proposed_items resource, to change it; null to propose a task.",
  ),
});

const ProposalIdsInputSchema = z.strictObject({
  reminderIds: z.array(z.uuid()).min(1).max(100).describe("The ids of the proposals."),
});

export const ReminderIdInputSchema = z.strictObject({
  reminderId: z.uuid().describe("The id of the Reminder, from find_reminders or save_reminder results."),
});

export const FindRemindersInputSchema = z.strictObject({
  listId: z.uuid().nullable().optional().describe("Only this list."),
  status: z.enum(["OPEN", "COMPLETED", "ALL", "PROPOSED"]).describe(
    "Open Reminders, completed ones or both; PROPOSED only for the tasks heard in the group that wait for its yes, which the others leave out.",
  ),
  dueFrom: z.iso.date().nullable().optional().describe("The first local due date, inclusive."),
  dueTo: z.iso.date().nullable().optional().describe("The last local due date, inclusive."),
  text: z.string().trim().min(1).nullable().optional().describe("Words found in the title or notes."),
  includeUndated: z.boolean().nullable().optional().describe(
    "true to also return the Reminders with no due date, whatever the due range, as a summary of pending items does.",
  ),
});

export const OfferReminderInputSchema = z.strictObject({
  sourceMessageId: z.string().min(1).max(200).describe("The id of the input whose images are offered."),
  title: z.string().trim().min(1).describe(
    "The suggested title of the pending item the images show, in the group's language, such as \"Retornar ao lead João sobre o orçamento\".",
  ),
  status: z.string().trim().min(1).nullable().describe(
    "The last status the images show, such as \"cliente pediu desconto e aguarda resposta\"; null when they show none.",
  ),
  listName: z.string().trim().min(1).describe(
    "The name of the group's list it would go on: a fitting list, or the group's default list name in its language when none fits.",
  ),
});

type ReminderAlertInput = z.infer<typeof ReminderAlertInputSchema>;
type ReminderAlert = Reminder["alerts"][number];
type ReminderRecurrenceInput = z.infer<typeof ReminderRecurrenceInputSchema>;
/** What the person said about a Reminder, as the entity takes it. */
type ReminderContent = Parameters<Reminder["edit"]>[1];

/**
 * The reference a Provider search gives a contacted Provider, and that the Runtime keeps as that person's external id:
 * `provider:<providerId>`. Any other reference is a person, whatever its form.
 */
const providerReferencePrefix = "provider:";
const ProviderIdSchema = z.uuidv7();

interface TalkTarget
{
  readonly personId?: string;
  readonly providerId?: string;
}

/** Whom a reference names: the Provider of `provider:<uuidv7>`, otherwise the person with that id. */
function talkTargetOf(reference: string | undefined): TalkTarget
{
  if (reference === undefined) return {};
  if (reference.startsWith(providerReferencePrefix))
  {
    const providerId = ProviderIdSchema.safeParse(reference.slice(providerReferencePrefix.length));
    if (providerId.success) return { providerId: providerId.data };
  }
  return { personId: reference };
}

/** A value the caller may send as null, since strict tool schemas require every key: null means not given. */
export function given<Value>(value: Value | null | undefined): Value | undefined
{
  return value ?? undefined;
}

/**
 * An alert as the entity takes it: only the fields of its kind, whatever the caller filled in for the others.
 */
function reminderAlert(alert: ReminderAlertInput): ReminderAlert
{
  if (alert.kind === "WHEN_TALKING")
  {
    const target = talkTargetOf(given(alert.targetReference));
    const personId = target.personId ?? given(alert.targetPersonId);
    const providerId = target.providerId ?? given(alert.targetProviderId);
    return {
      kind: "WHEN_TALKING",
      ...(personId === undefined ? {} : { targetPersonId: personId }),
      ...(providerId === undefined ? {} : { targetProviderId: providerId }),
      targetName: alert.targetName,
      insistUntilConfirmed: false,
    };
  }
  const insistUntilConfirmed = alert.insistUntilConfirmed === true;
  const at = given(alert.at);
  const offsetMinutes = given(alert.offsetMinutes);
  if (alert.kind === "AT") return { kind: "AT", ...(at === undefined ? {} : { at }), insistUntilConfirmed };
  return {
    kind: "BEFORE_DUE",
    ...(offsetMinutes === undefined ? {} : { offsetMinutes }),
    insistUntilConfirmed,
  };
}

/** A recurrence as the entity takes it, without the fields the caller left null. */
export function reminderRecurrence(recurrence: ReminderRecurrenceInput): NonNullable<Reminder["recurrence"]>
{
  const weekdays = given(recurrence.weekdays);
  const until = given(recurrence.until);
  return {
    frequency: recurrence.frequency,
    interval: recurrence.interval,
    ...(weekdays === undefined ? {} : { weekdays }),
    ...(until === undefined ? {} : { until }),
  };
}

/** Whether a call gives a value to a field it may also clear. */
function givesValue(input: SaveReminderInput, field: ClearableReminderField): boolean
{
  const values = {
    notes: input.notes,
    section: input.section,
    priority: input.priority,
    parent: input.parentId,
    dueDate: input.dueDate,
    dueTime: input.dueTime,
    alerts: input.alerts,
    recurrence: input.recurrence,
    links: input.links,
    tags: input.tags,
    assignee: input.assigneeId,
  } satisfies Record<ClearableReminderField, unknown>;
  return given(values[field]) !== undefined;
}

/** The speaker's local date and time at an instant, as YYYY-MM-DDTHH:mm. */
export function localMoment(now: Date, timeZone: string): string
{
  return now.toLocaleString("sv-SE", { timeZone }).replace(" ", "T").slice(0, 16);
}

/** Why a local moment is not one to repeat a Reminder at, to the minute as people say it, or null when it is. */
function outsideRepetitionWindow(
  at: string,
  now: Date,
  timeZone: string,
): "NOT_IN_THE_FUTURE" | "TOO_SOON" | "TOO_FAR" | null
{
  const after = (minutes: number): string =>
    localMoment(new Date(now.getTime() + minutes * 60 * 1000), timeZone);
  if (at <= after(0)) return "NOT_IN_THE_FUTURE";
  if (at < after(soonestRepetitionMinutes)) return "TOO_SOON";
  return at > after(latestRepetitionMinutes) ? "TOO_FAR" : null;
}

/** The local date and time an alert fires, as YYYY-MM-DDTHH:mm, or null when it has no moment. */
function localAlertMoment(reminder: Reminder, alert: ReminderAlert): string | null
{
  if (alert.at !== undefined) return alert.at.slice(0, 16);
  if (alert.offsetMinutes === undefined || reminder.dueDate === null) return null;
  // The due wall clock read as if it were UTC, so subtracting minutes stays on the same wall clock. With no due time,
  // the alert fires at 9:00 on the day it falls on.
  const due = Date.parse(`${reminder.dueDate}T${reminder.dueTime?.slice(0, 5) ?? "09:00"}:00Z`);
  const moment = new Date(due - alert.offsetMinutes * 60 * 1000).toISOString();
  return reminder.dueTime === null ? `${moment.slice(0, 10)}T09:00` : moment.slice(0, 16);
}

/** Whether a Reminder has alerts and every one of them is already past for the speaker. */
function onlyPastAlerts(reminder: Reminder, localNowMoment: string): boolean
{
  return reminder.alerts.length > 0
    && reminder.alerts.every((alert) =>
    {
      const moment = localAlertMoment(reminder, alert);
      return moment !== null && moment <= localNowMoment;
    });
}

const ModelAlertSchema = z.strictObject({
  kind: z.enum(["AT", "BEFORE_DUE", "WHEN_TALKING"]),
  at: z.string().optional(),
  offsetMinutes: z.int().optional(),
  whenTalkingTo: z.string().optional(),
  insistUntilConfirmed: z.boolean(),
});

/** A Reminder as the caller sees it, compact: its id is what complete and delete take. */
const ModelReminderSchema = z.strictObject({
  id: z.uuid(),
  title: z.string(),
  listId: z.uuid(),
  list: z.string(),
  /** "personal" for a person's own list, "group" for a group's. */
  owner: z.enum(["personal", "group"]),
  notes: z.string().optional(),
  section: z.string().optional(),
  dueDate: z.string().optional(),
  dueTime: z.string().optional(),
  alerts: z.array(ModelAlertSchema).optional(),
  recurrence: z.strictObject({
    frequency: z.string(),
    interval: z.int(),
    weekdays: z.array(z.int()).readonly().optional(),
    until: z.string().optional(),
  }).optional(),
  dailySummary: z.literal(true).optional(),
  assigneeId: z.string().optional(),
  /** Whether a group's Reminder is reminded in private, and not in the group. */
  alertsInPrivate: z.literal(true).optional(),
  caseId: z.uuid().optional(),
  /** What the Runtime keeps to link work to this Reminder: given on an open Reminder, to pass into the work opened for it. */
  workReference: z.string().optional(),
  /** Whether the work opened for this Reminder is going on: it has work linked, still open, and is not completed. */
  caseOpen: z.literal(true).optional(),
  /** Whether Jarvix writes to someone outside the conversation at the Reminder's alert, for the person. */
  writesToSomeone: z.literal(true).optional(),
  completedAt: z.string().optional(),
  /** On a proposal alone: WAITING until the group is asked about it, then ASKED. */
  proposal: z.enum(["WAITING", "ASKED"]).optional(),
});
type ModelReminder = z.infer<typeof ModelReminderSchema>;

/** The reference the Runtime keeps to link work to an open Reminder: `reminder:<id>`. */
const workReferencePrefix = "reminder:";

function modelReminder(entry: ReminderEntry): ModelReminder
{
  const reminder = entry.reminder;
  return {
    id: reminder.id,
    title: reminder.title,
    listId: entry.list.id,
    list: entry.list.name,
    owner: entry.list.ownerKind === "GROUP" ? "group" : "personal",
    ...(reminder.notes === null ? {} : { notes: reminder.notes }),
    ...(reminder.section === null ? {} : { section: reminder.section }),
    ...(reminder.dueDate === null ? {} : { dueDate: reminder.dueDate }),
    ...(reminder.dueTime === null ? {} : { dueTime: reminder.dueTime }),
    ...(reminder.alerts.length === 0
      ? {}
      : {
        alerts: reminder.alerts.map((alert) => ({
          kind: alert.kind,
          ...(alert.at === undefined ? {} : { at: alert.at }),
          ...(alert.offsetMinutes === undefined ? {} : { offsetMinutes: alert.offsetMinutes }),
          ...(alert.targetName === undefined ? {} : { whenTalkingTo: alert.targetName }),
          insistUntilConfirmed: alert.insistUntilConfirmed,
        })),
      }),
    ...(reminder.recurrence === null ? {} : { recurrence: reminder.recurrence }),
    ...(reminder.dailySummary ? { dailySummary: true as const } : {}),
    ...(reminder.assigneeId === null ? {} : { assigneeId: reminder.assigneeId }),
    ...(reminder.alertsInPrivate ? { alertsInPrivate: true as const } : {}),
    ...(reminder.caseId === null ? {} : { caseId: reminder.caseId }),
    ...(reminder.completedAt === null && reminder.proposedAt === null
      ? { workReference: `${workReferencePrefix}${reminder.id}` }
      : {}),
    ...(reminder.caseId !== null && reminder.caseOpen && reminder.completedAt === null
      ? { caseOpen: true as const }
      : {}),
    ...(reminder.recipient === null ? {} : { writesToSomeone: true as const }),
    ...(reminder.completedAt === null ? {} : { completedAt: reminder.completedAt }),
    ...(reminder.proposedAt === null
      ? {}
      : { proposal: reminder.proposalAskedAt === null ? "WAITING" as const : "ASKED" as const }),
  };
}

const SaveReminderOutputSchema = z.strictObject({
  saved: z.boolean(),
  reason: z.enum(["NOT_IN_THE_FUTURE"]).optional(),
  reminder: ModelReminderSchema.optional(),
  /** The list a call created with no Reminder in it. */
  list: z.strictObject({ id: z.uuid(), name: z.string() }).optional(),
  /** Whether the assignee's notice was kept, when a new assignee other than the speaker was named. */
  notified: z.boolean().optional(),
  refused: z.string().optional(),
});
type SaveReminderOutput = z.infer<typeof SaveReminderOutputSchema>;
const AcceptProposalsOutputSchema = z.strictObject({
  accepted: z.array(ModelReminderSchema),
  notWaiting: z.array(z.uuid()).describe(
    "The ids that were not noted: no longer proposals, as already noted, discarded or too old, or tasks heard after the question, which the group is asked about later.",
  ),
  refused: z.string().optional(),
});
const DiscardProposalsOutputSchema = z.strictObject({
  discarded: z.array(z.uuid()).readonly(),
  refused: z.string().optional(),
});
/** A proposal as the platform asks the Group about it. */
const AskedProposalSchema = z.strictObject({
  reminderId: z.uuid(),
  title: z.string(),
  notes: z.string().optional(),
  list: z.string(),
  assigneeId: z.string().optional(),
  dueDate: z.string().optional(),
  dueTime: z.string().optional(),
});
const AskProposalsInputSchema = z.strictObject({
  askedAt: z.iso.datetime({ offset: true }).describe(
    "The moment the group went quiet, the same whenever the same notice of it is handled again.",
  ),
});
const AskProposalsOutputSchema = z.strictObject({
  proposals: z.array(AskedProposalSchema),
  refused: z.string().optional(),
});
const DiscardGroupProposalsInputSchema = z.strictObject({
  reminderIds: z.array(z.uuid()).min(1).nullable().describe(
    "The ids of the proposals; null for every one the group was not asked about yet.",
  ),
});
const CompleteReminderOutputSchema = z.strictObject({
  completed: z.boolean(),
  reminder: ModelReminderSchema.optional(),
  /** The due date of the next occurrence a recurring Reminder's completion created. */
  nextDueDate: z.string().optional(),
  refused: z.string().optional(),
});
const DeleteReminderOutputSchema = z.strictObject({ deleted: z.boolean(), refused: z.string().optional() });
const FindRemindersOutputSchema = z.strictObject({
  reminders: z.array(ModelReminderSchema).readonly(),
  refused: z.string().optional(),
});
export const FireTalkAlertsInputSchema = z.strictObject({
  talkedPersonId: z.string().min(1).max(200).nullable().describe(
    "The id of the person the caller just talked with; null when it was a provider. Exactly one of the two is given.",
  ),
  talkedProviderId: z.string().min(1).max(200).nullable().describe(
    "The id of the provider the caller just talked with; null when it was a person.",
  ),
}).refine((input) => (input.talkedPersonId === null) !== (input.talkedProviderId === null), {
  error: "Give exactly one of talkedPersonId and talkedProviderId.",
});

const EraseGroupInputSchema = z.strictObject({
  groupId: z.string().min(1).max(200).describe("The group that was deleted."),
});

const EraseGroupOutputSchema = z.strictObject({ erased: z.literal(true) });

const EraseAgentInputSchema = z.strictObject({});

const EraseAgentOutputSchema = z.strictObject({ erased: z.literal(true) });

const EraseTenantInputSchema = z.strictObject({});

const EraseTenantOutputSchema = z.strictObject({ erased: z.literal(true) });

const ErasePersonInputSchema = z.strictObject({
  personId: z.string().min(1).max(200).describe("The person who was erased, as the platform knows them."),
});

const ErasePersonOutputSchema = z.strictObject({ erased: z.literal(true) });

export const CompleteWorkRemindersInputSchema = z.strictObject({
  reminderId: z.uuid().nullable().describe(
    "The id of the Reminder to complete, when the work that ended was its delegation; null when caseId is given.",
  ),
  caseId: z.uuid().nullable().describe(
    "The id of the case that ended, whose open Reminders are all completed; null when reminderId is given.",
  ),
}).refine((input) => (input.reminderId === null) !== (input.caseId === null), {
  error: "Give exactly one of reminderId and caseId.",
});
export const SetWorkRemindersOpenInputSchema = z.strictObject({
  caseId: z.uuid().describe("The id of the case whose open Reminders are told."),
  open: z.boolean().describe(
    "Whether the case is going on: false when it closed or merged, true when it reopened.",
  ),
});
const SetWorkRemindersOpenOutputSchema = z.strictObject({
  changed: z.array(z.uuid()).describe(
    "The ids of the Reminders whose state this call changed; none when all already had it or were unseen.",
  ),
  refused: z.string().optional(),
});
export const LinkWorkReminderInputSchema = z.strictObject({
  reminderId: z.uuid().describe("The id of the open Reminder the work was opened for."),
  caseId: z.uuid().describe("The id of the work, now going on."),
});
const LinkWorkReminderOutputSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("LINKED") }),
  z.strictObject({
    status: z.literal("REFUSED"),
    code: z.enum(["LINKED_TO_ANOTHER_WORK", "REMINDER_UNAVAILABLE"]).describe(
      "REMINDER_UNAVAILABLE: no such open Reminder of the caller, whoever it belongs to.",
    ),
  }),
]);
export const InsistAgainInputSchema = z.strictObject({
  reminderId: z.uuid().describe("The id of the Reminder whose insisting alert just went off."),
  at: z.iso.datetime({ local: true, precision: -1 }).refine((at) => !at.endsWith("Z"), {
    error: "Give the local date and time in the person's timezone, with no Z and no offset.",
  }).describe(
    "The local date and time, in the person's timezone, with no Z and no offset, such as 2026-12-25T09:00, when to remind again: at least 15 minutes and at most 7 days from now.",
  ),
});
const InsistAgainOutputSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("MOVED") }),
  z.strictObject({
    status: z.literal("REFUSED"),
    code: z.enum([
      "REMINDER_UNAVAILABLE",
      "NOT_YOURS",
      "NOT_IN_THE_FUTURE",
      "TOO_SOON",
      "TOO_FAR",
      "NOTHING_WAITING",
    ]).describe(
      "REMINDER_UNAVAILABLE: no such open Reminder of the caller. NOT_YOURS: it is for someone else. NOT_IN_THE_FUTURE: at is now or past. TOO_SOON: at is less than 15 minutes from now. TOO_FAR: at is more than 7 days from now. NOTHING_WAITING: it has no repetition waiting.",
    ),
  }),
]);
const CompleteWorkRemindersOutputSchema = z.strictObject({
  completed: z.array(z.uuid()).describe(
    "The ids of the Reminders this call completed; none when all were done or unseen.",
  ),
  refused: z.string().optional(),
});
const FireTalkAlertsOutputSchema = z.strictObject({
  fired: z.array(z.strictObject({
    reminderId: z.uuid(),
    alertIndex: z.int(),
    title: z.string(),
    targetName: z.string(),
    noticeId: z.uuid(),
  })).readonly(),
  refused: z.string().optional(),
});
const OfferReminderOutputSchema = z.strictObject({ offered: z.boolean(), refused: z.string().optional() });

const noPersonRefusal =
  "Reminders are kept for an identified person, in their own conversation or their group's.";
const unknownReminderRefusal =
  "That id is not a Reminder of this person or group. Call find_reminders and use its id.";
const assigneeRefusal =
  "Only a member of the Group that owns the list can be assigned, and a personal list has no assignee.";
const privateAlertsRefusal =
  "With no assignee, the private alerts of this Reminder would reach only who created it, not the person speaking. Offer to assign it to them, and save it with assigneeId and alertsInPrivate together once they agree.";
const proposalPlaceRefusal =
  "Only a task heard in a group's conversation is proposed, and it stays on that group's lists.";
const proposedRefusal =
  "That is only a proposal, which the group has not said yes to. Accept it with accept_proposals first, or discard it with discard_proposals.";
const unknownListRefusal = "That id is not a list of this person or group.";

/** Why a call's clear cannot apply, or undefined when it can. */
function clearRefusal(input: SaveReminderInput, previous: Reminder | null): string | undefined
{
  const cleared = given(input.clear) ?? [];
  const both = cleared.filter((field) => givesValue(input, field));
  if (both.length > 0)
  {
    return `Invalid input: ${both.join(", ")} given and cleared at once; give a value or clear it, not both.`;
  }
  const keepsRecurrence = !cleared.includes("recurrence")
    && (given(input.recurrence) !== undefined || (previous?.recurrence ?? null) !== null);
  if (cleared.includes("dueDate") && keepsRecurrence)
  {
    return "A recurring Reminder keeps a due date: clear its recurrence too, or give another due date.";
  }
  return undefined;
}

/**
 * The content the caller asked for: what it gave, over what the Reminder already had, without what it cleared. A
 * cleared due date takes its time and the alerts counted from it along; a cleared recurrence ends a daily summary.
 */
function reminderContent(
  input: SaveReminderInput,
  givenAlerts: readonly ReminderAlert[] | undefined,
  previous: Reminder | null,
  title: string,
  parentReminderId: string | null,
  onGroupList: boolean,
): ReminderContent
{
  const cleared = new Set<ClearableReminderField>(given(input.clear) ?? []);
  const undated = cleared.has("dueDate");
  const alerts = cleared.has("alerts") ? [] : givenAlerts ?? previous?.alerts ?? [];
  const givenRecurrence = given(input.recurrence);
  const recurrence = cleared.has("recurrence")
    ? null
    : givenRecurrence === undefined
    ? previous?.recurrence ?? null
    : reminderRecurrence(givenRecurrence);
  return {
    title,
    notes: cleared.has("notes") ? null : given(input.notes) ?? previous?.notes ?? null,
    section: cleared.has("section") ? null : given(input.section) ?? previous?.section ?? null,
    links: cleared.has("links") ? [] : given(input.links) ?? previous?.links ?? [],
    tags: cleared.has("tags") ? [] : given(input.tags) ?? previous?.tags ?? [],
    priority: cleared.has("priority") ? null : given(input.priority) ?? previous?.priority ?? null,
    flagged: given(input.flagged) ?? previous?.flagged ?? false,
    parentReminderId: cleared.has("parent") ? null : parentReminderId,
    dueDate: undated ? null : given(input.dueDate) ?? previous?.dueDate ?? null,
    dueTime: undated || cleared.has("dueTime") ? null : given(input.dueTime) ?? previous?.dueTime ?? null,
    alerts: undated ? alerts.filter((alert) => alert.kind !== "BEFORE_DUE") : alerts,
    recurrence,
    dailySummary: recurrence === null ? false : given(input.dailySummary) ?? previous?.dailySummary ?? false,
    assigneeId: cleared.has("assignee") ? null : given(input.assigneeId) ?? previous?.assigneeId ?? null,
    alertsInPrivate: onGroupList && (given(input.alertsInPrivate) ?? previous?.alertsInPrivate ?? false),
    recipient: keptRecipient(input.recipient) ?? previous?.recipient ?? null,
    // The work a Reminder is linked to is never the model's to name: only link_work_reminder sets it.
    caseId: previous?.caseId ?? null,
    caseOpen: previous?.caseOpen ?? false,
  };
}

/** The time zone of the person speaking, as the platform last told it; the service's own only where it never did. */
export function zoneOf(recipients: readonly ReminderRecipient[], actorId: string, fallback: string): string
{
  return recipients.find((recipient) => recipient.recipientId === actorId)?.timeZone ?? fallback;
}

/** Create or change a Reminder as a call asks, or, when `proposing`, a proposal of the Group. */
async function saveReminder(
  input: SaveReminderInput,
  audience: ReminderAudience | null,
  { reminders, now, timeZone }: ReminderToolDependencies,
  proposing: boolean,
): Promise<SaveReminderOutput>
{
  if (audience === null) return { saved: false, refused: noPersonRefusal };
  if (proposing && audience.owner.kind !== "GROUP") return { saved: false, refused: proposalPlaceRefusal };
  let previous: ReminderEntry | null = null;
  const reminderId = given(input.reminderId);
  const listId = given(input.listId);
  const newListName = given(input.newListName);
  if (listId !== undefined && newListName !== undefined)
  {
    return {
      saved: false,
      refused: "Give either listId for a list or newListName for a new list, not both.",
    };
  }
  if (reminderId !== undefined)
  {
    previous = await reminders.read(audience.scope, audience.owners, reminderId);
    if (previous === null) return { saved: false, refused: unknownReminderRefusal };
    if (proposing && previous.reminder.proposedAt === null)
    {
      return { saved: false, refused: "That Reminder is already noted. Change it with save_reminder." };
    }
  }
  let targetListId = previous?.reminder.listId;
  if (listId !== undefined)
  {
    const lists = await reminders.lists(audience.scope, audience.owners);
    if (!lists.some((list) => list.id === listId)) return { saved: false, refused: unknownListRefusal };
    targetListId = listId;
  }
  else if (newListName !== undefined)
  {
    const named = await reminders.listNamed(audience.scope, audience.owner, newListName);
    // A new list asked for with nothing in it yet is created on its own.
    if (!proposing && previous === null && given(input.title) === undefined)
    {
      return { saved: true, list: { id: named.id, name: named.name } };
    }
    targetListId = named.id;
  }
  if (targetListId === undefined)
  {
    return { saved: false, refused: "Choose a list by its id, or name a new list." };
  }
  const title = given(input.title) ?? previous?.reminder.title;
  if (title === undefined) return { saved: false, refused: "A new Reminder needs a title." };
  let parentReminderId = previous?.reminder.parentReminderId ?? null;
  const parentId = given(input.parentId);
  if (parentId !== undefined)
  {
    const parent = await reminders.read(audience.scope, audience.owners, parentId);
    if (parent === null) return { saved: false, refused: unknownReminderRefusal };
    // It would be deleted with a proposal that nobody answers.
    if (parent.reminder.proposedAt !== null) return { saved: false, refused: proposedRefusal };
    parentReminderId = parentId;
  }
  // Checked when the assignee or the list changes, so a Reminder whose assignee later left can still be edited.
  const assigneeId = given(input.assigneeId);
  if (
    assigneeId !== undefined
    && (assigneeId !== previous?.reminder.assigneeId || targetListId !== previous.reminder.listId)
    && !await reminders.canAssign(audience.scope, targetListId, assigneeId)
  )
  {
    return { saved: false, refused: assigneeRefusal };
  }
  const onGroupList = (await reminders.lists(audience.scope, audience.owners))
    .some((list) => list.id === targetListId && list.ownerKind === "GROUP");
  if (!onGroupList && (proposing || (previous !== null && previous.reminder.proposedAt !== null)))
  {
    return { saved: false, refused: proposalPlaceRefusal };
  }
  const clearing = clearRefusal(input, previous?.reminder ?? null);
  if (clearing !== undefined) return { saved: false, refused: clearing };
  const givenAlerts = given(input.alerts)?.map(reminderAlert);
  const content = reminderContent(
    input,
    givenAlerts,
    previous?.reminder ?? null,
    title,
    parentReminderId,
    onGroupList,
  );
  if (
    content.alertsInPrivate && given(input.alertsInPrivate) === true && content.assigneeId === null
    && previous !== null && previous.reminder.createdById !== audience.actorId
  )
  {
    return { saved: false, refused: privateAlertsRefusal };
  }
  let candidate: Reminder;
  try
  {
    candidate = previous === null
      ? proposing
        ? Reminder.propose(targetListId, content, audience.actorId, now().toISOString())
        : Reminder.create(targetListId, content, audience.actorId, now().toISOString())
      : previous.reminder.edit(targetListId, content);
  }
  catch (error)
  {
    if (error instanceof z.ZodError)
    {
      return { saved: false, refused: error.issues.map((issue) => issue.message).join(" ") };
    }
    throw error;
  }
  if (previous !== null && previous.reminder.completedAt !== null)
  {
    return { saved: false, refused: "That Reminder is already completed." };
  }
  // An alert is only ever scheduled for a moment still to come.
  const timingChanged = given(input.alerts) !== undefined || given(input.dueDate) !== undefined
    || given(input.dueTime) !== undefined;
  const recipients = await reminders.recipients(
    audience.scope,
    audience.owners,
    audience.actorId,
    timeZone,
  );
  if (
    timingChanged
    && onlyPastAlerts(candidate, localMoment(now(), zoneOf(recipients, audience.actorId, timeZone)))
  )
  {
    return {
      saved: false,
      reason: "NOT_IN_THE_FUTURE" as const,
      refused: "Every alert of this Reminder is already past: ask the person for a later moment.",
    };
  }
  const saved = await reminders.save(
    audience.scope,
    audience.owners,
    candidate,
    recipients,
  );
  const entry = await reminders.read(audience.scope, audience.owners, saved.id);
  if (entry === null) throw new Error("The saved Reminder is not available to this caller");
  // A new assignee other than the speaker is told once, by a notice for the platform. In the conversation of the
  // group that owns the list there is none: what is answered there already tells the group. A proposal tells nobody.
  const newAssignee = saved.assigneeId !== null
    && saved.proposedAt === null
    && saved.assigneeId !== (previous?.reminder.assigneeId ?? null)
    && saved.assigneeId !== audience.actorId
    && !(audience.owner.kind === "GROUP" && audience.owner.id === entry.list.ownerId);
  return {
    saved: true,
    reminder: modelReminder(entry),
    ...(newAssignee ? { notified: await reminders.notifyAssignee(audience.scope, saved.id) } : {}),
  };
}

/** The tools of the reminders service, for one call's person or group. */
export function registerReminderTools(
  server: McpServer,
  audience: ReminderAudience | null,
  dependencies: ReminderToolDependencies,
): void
{
  const { reminders, now, timeZone, log } = dependencies;

  server.registerTool("save_reminder", {
    description:
      "Create a Reminder, or change one by its id: something to do, buy, pick up or remember, with or without a due date, on one Reminder list. Choose the list by what the Reminder is, or name a new list when none fits; a list asked for with nothing in it yet is created by its name alone, with no title. A Reminder to be reminded of at a moment has an alert at that moment. A Group's Reminder may be assigned to a member by id. A Reminder already completed or a change it does not allow is refused with the reason. Whenever the person gives or corrects a detail of a Reminder, such as a description, an address or a name, in answer to an alert or on their own, change that Reminder by its id in the same turn and keep the detail in its notes, so that the next alert does not ask again.",
    inputSchema: SaveReminderInputSchema,
    outputSchema: SaveReminderOutputSchema,
  }, (input) => sized(log, "save_reminder", () => saveReminder(input, audience, dependencies, false)));

  server.registerTool("propose_reminder", {
    description:
      "Keep a task that people agreed on in the group, without a word to anyone, as a proposal: once their conversation settles, the group is asked whether to note it, and only a yes makes it a Reminder. Change a proposal by its id when the same task is said again, never proposing it twice. Something the group is only out of, such as \"acabou o café\", is saved with save_reminder instead.",
    inputSchema: ProposeReminderInputSchema,
    outputSchema: SaveReminderOutputSchema,
  }, (input) => sized(log, "propose_reminder", () => saveReminder(input, audience, dependencies, true)));

  server.registerTool("accept_proposals", {
    description:
      "Note the tasks that the group was asked about, by their ids, when someone in it says yes: each becomes a Reminder with its alerts. Before it, correct with save_reminder any that the answer changes, such as \"a do Pedro é na sexta\". When the yes is for some only, accept those and discard the others. Get the ids with find_reminders, status PROPOSED, and give only the ones whose proposal is ASKED: a WAITING one was heard later, the group has not read it, and it has its own question.",
    inputSchema: ProposalIdsInputSchema,
    outputSchema: AcceptProposalsOutputSchema,
  }, (input) =>
    sized(log, "accept_proposals", async () =>
    {
      if (audience === null) return { accepted: [], notWaiting: input.reminderIds, refused: noPersonRefusal };
      const recipients = await reminders.recipients(
        audience.scope,
        audience.owners,
        audience.actorId,
        timeZone,
      );
      const named = await Promise.all(
        input.reminderIds.map((id) => reminders.read(audience.scope, audience.owners, id)),
      );
      // A yes answers the question that the group read, so a task heard after it is left for its own.
      const asked = named.flatMap((entry) =>
        entry === null || entry.reminder.proposalAskedAt === null ? [] : [entry.reminder.id]
      );
      const ids = await reminders.acceptProposals(audience.scope, audience.owners, asked, recipients);
      const entries = await Promise.all(
        ids.map((id) => reminders.read(audience.scope, audience.owners, id)),
      );
      return {
        accepted: entries.flatMap((entry) => entry === null ? [] : [modelReminder(entry)]),
        notWaiting: input.reminderIds.filter((id) => !ids.includes(id)),
      };
    }));

  server.registerTool("discard_proposals", {
    description:
      "Forget tasks proposed for the group, by their ids, when it says no to them, or when one of them is already done or no longer wanted. Nothing is noted.",
    inputSchema: ProposalIdsInputSchema,
    outputSchema: DiscardProposalsOutputSchema,
  }, (input) =>
    sized(log, "discard_proposals", async () =>
      audience === null
        ? { discarded: [], refused: noPersonRefusal }
        : {
          discarded: await reminders.discardProposals(audience.scope, audience.owners, input.reminderIds),
        }));

  server.registerTool("complete_reminder", {
    description:
      "Mark a Reminder done, by its id, whenever the person says in any words that what it asked for is already done, such as \"feito\", \"comprei\", \"já fiz\", \"já resolvi isso\", \"pode tirar da lista\" or \"era só isso, já está certo\", also when it answers an alert of that Reminder. Do it in that same turn, before thanking them: thanking without this call leaves the Reminder open and its alerts going. When the person's message quotes one of ours, quotedRequests names what that message was sent for: if its externalRequestId starts with reminder-alert:, reminder-insist:, reminder-talk:, reminder-assigned: or reminder-delegation:, the Reminder is the id between the first and the second colon. Complete that one directly, without asking which, even when others have the same title; only a quoted daily summary is not itself what was done, so find the Reminder they mean. Without such a quote, if you do not have the id, call find_reminders first (status OPEN, the words of the title) and complete the one that matches; ask only when two fit. Its alerts still to come are cancelled, and it is kept as completed. A recurring Reminder completes only this occurrence, and nextDueDate is the next one's due date.",
    inputSchema: ReminderIdInputSchema,
    outputSchema: CompleteReminderOutputSchema,
  }, (input) =>
    sized(log, "complete_reminder", async () =>
    {
      if (audience === null) return { completed: false, refused: noPersonRefusal };
      const entry = await reminders.read(audience.scope, audience.owners, input.reminderId);
      if (entry === null) return { completed: false, refused: unknownReminderRefusal };
      if (entry.reminder.proposedAt !== null) return { completed: false, refused: proposedRefusal };
      const recipients = await reminders.recipients(
        audience.scope,
        audience.owners,
        audience.actorId,
        timeZone,
      );
      const { next } = await reminders.complete(
        audience.scope,
        audience.owners,
        entry.reminder.id,
        localMoment(now(), zoneOf(recipients, audience.actorId, timeZone)).slice(0, 10),
        recipients,
      );
      const completed = await reminders.read(audience.scope, audience.owners, entry.reminder.id);
      if (completed === null) throw new Error("The completed Reminder is not available to this caller");
      return {
        completed: true,
        reminder: modelReminder(completed),
        ...(next?.dueDate == null ? {} : { nextDueDate: next.dueDate }),
      };
    }));

  server.registerTool("insist_again", {
    description:
      "Choose when an insisting Reminder is repeated next, when its alert that insists until the person confirms has just gone off. Without this call, or when it is refused, it repeats at the same time tomorrow. It moves that one waiting repetition and never adds a second. Completing the Reminder stops it.",
    inputSchema: InsistAgainInputSchema,
    outputSchema: InsistAgainOutputSchema,
  }, (input) =>
    sized(log, "insist_again", async () =>
    {
      if (audience === null) return { status: "REFUSED" as const, code: "REMINDER_UNAVAILABLE" as const };
      const entry = await reminders.read(audience.scope, audience.owners, input.reminderId);
      if (entry === null || entry.reminder.completedAt !== null)
      {
        return { status: "REFUSED" as const, code: "REMINDER_UNAVAILABLE" as const };
      }
      const { reminder } = entry;
      if (
        reminder.recipient !== null
        || (reminder.assigneeId !== null && reminder.assigneeId !== audience.actorId)
      )
      {
        return { status: "REFUSED" as const, code: "NOT_YOURS" as const };
      }
      const recipients = await reminders.recipients(
        audience.scope,
        audience.owners,
        audience.actorId,
        timeZone,
      );
      const zone = zoneOf(recipients, audience.actorId, timeZone);
      const outside = outsideRepetitionWindow(input.at.slice(0, 16), now(), zone);
      if (outside !== null) return { status: "REFUSED" as const, code: outside };
      const moved = await reminders.insistAgain(
        audience.scope,
        reminder.id,
        audience.actorId,
        input.at.slice(0, 16),
        zone,
      );
      return moved
        ? { status: "MOVED" as const }
        : { status: "REFUSED" as const, code: "NOTHING_WAITING" as const };
    }));

  server.registerTool("delete_reminder", {
    description:
      "Delete a Reminder, by its id, with its subtasks, when the person asks to remove it. Its alerts still to come are cancelled.",
    inputSchema: ReminderIdInputSchema,
    outputSchema: DeleteReminderOutputSchema,
  }, (input) =>
    sized(log, "delete_reminder", async () =>
    {
      if (audience === null) return { deleted: false, refused: noPersonRefusal };
      const entry = await reminders.read(audience.scope, audience.owners, input.reminderId);
      if (entry === null) return { deleted: false, refused: unknownReminderRefusal };
      await reminders.delete(audience.scope, audience.owners, entry.reminder.id);
      return { deleted: true };
    }));

  let limited: number | undefined;
  server.registerTool("find_reminders", {
    description:
      "Find Reminders on this conversation's lists, such as what is due today or what is left to buy, to answer the person or to get the id of a Reminder to change, complete or delete. Each result has its id, its list and whose list it is.",
    inputSchema: FindRemindersInputSchema,
    outputSchema: FindRemindersOutputSchema,
  }, (input) =>
    sized(log, "find_reminders", async () =>
    {
      limited = undefined;
      if (audience === null) return { reminders: [], refused: noPersonRefusal };
      const listId = given(input.listId);
      if (listId !== undefined)
      {
        const lists = await reminders.lists(audience.scope, audience.owners);
        if (!lists.some((list) => list.id === listId)) return { reminders: [], refused: unknownListRefusal };
      }
      // One more than the limit is asked for, only to know whether the result was cut.
      const found = await reminders.find(audience.scope, audience.owners, {
        status: input.status,
        ...(listId === undefined ? {} : { listId }),
        ...(input.dueFrom == null ? {} : { dueFrom: input.dueFrom }),
        ...(input.dueTo == null ? {} : { dueTo: input.dueTo }),
        ...(input.text == null ? {} : { text: input.text }),
        ...(input.includeUndated === true ? { includeUndated: true } : {}),
      }, maximumFoundReminders + 1);
      if (found.length > maximumFoundReminders) limited = maximumFoundReminders;
      return { reminders: found.slice(0, maximumFoundReminders).map(modelReminder) };
    }, () => limited));

  server.registerTool("offer_reminder", {
    description:
      "Offer what this input's images with no words show as one pending item of the group: its sender is asked, in their own conversation, whether to keep it on the named list of the group, with the suggested title and the last status the images show. Call it at most once per input, for all of its images together.",
    inputSchema: OfferReminderInputSchema,
    outputSchema: OfferReminderOutputSchema,
  }, (input) =>
    sized(log, "offer_reminder", async () =>
    {
      if (audience === null || audience.owner.kind !== "GROUP")
      {
        return { offered: false, refused: "Only a group member's message is offered as a pending item." };
      }
      const offered = await reminders.offer(audience.scope, {
        senderId: audience.actorId,
        groupId: audience.owner.id,
        sourceMessageId: input.sourceMessageId,
        title: input.title,
        status: input.status,
        listName: input.listName,
      });
      // The group's list is there for the sender's yes, in their own conversation, to place the item on.
      if (offered) await reminders.listNamed(audience.scope, audience.owner, input.listName);
      return { offered };
    }));
}

/** Whom the alerts of the Reminders of a platform call reach, for saving them again with the same alerts. */
async function workRecipients(
  audience: ReminderGroupAudience,
  reminders: IReminderRepository,
  timeZone: string,
): Promise<readonly ReminderRecipient[]>
{
  const actorId = audience.actorId ?? "";
  return (await reminders.recipients(audience.scope, audience.owners, actorId, timeZone))
    .filter((recipient) => recipient.recipientId !== "");
}

/**
 * The tool only the platform calls, at /mcp/platform: it tells the service that the caller talked with a person
 * or a provider. No model is offered it.
 */
export function registerPlatformReminderTools(
  server: McpServer,
  caller: PlatformCustomerCaller,
  dependencies: ReminderToolDependencies,
): void
{
  // Every tool but the one that erases the customer is for one agent: these refuse a call that names none.
  const agentScope = (): ReminderScope => scopeOf(withAgent(caller));
  const callAudience = (): ReminderGroupAudience | null => reminderPlatformAudience(withAgent(caller));
  const { reminders, log, now, timeZone } = dependencies;

  server.registerTool("fire_talk_alerts", {
    description:
      "Fire the \"when talking\" alerts of the caller that wait for the person or provider they just talked with: each fires once, and the platform is told in a notice. Call it when the caller exchanges a message with that person or provider, never for the caller's own message. In a group's conversation, talkedPersonId is the person who talked in the group: the alerts waiting for them fire for every other member of the group; a provider's alerts fire for every member of the group.",
    inputSchema: FireTalkAlertsInputSchema,
    outputSchema: FireTalkAlertsOutputSchema,
  }, (input) =>
    sized(log, "fire_talk_alerts", async () =>
    {
      const audience = callAudience();
      if (audience === null) return { fired: [], refused: noPersonRefusal };
      // In a group's conversation the group alone decides who the alerts fire for; the caller's own id is for no group.
      const fired = await reminders.fireTalkAlerts(
        audience.scope,
        audience.actorId ?? "",
        {
          personId: input.talkedPersonId,
          providerId: input.talkedProviderId,
        },
        audience.owner.kind === "GROUP" ? audience.owner.id : null,
      );
      return { fired };
    }));

  server.registerTool("ask_proposals", {
    description:
      "The group's conversation settled: mark as asked the tasks proposed in it until then, and return the ones to ask the group about now, in one message. Calling again with the same askedAt returns the same ones. With none, nothing is to be asked.",
    inputSchema: AskProposalsInputSchema,
    outputSchema: AskProposalsOutputSchema,
  }, (input) =>
    sized(log, "ask_proposals", async () =>
    {
      const audience = callAudience();
      if (audience?.owner.kind !== "GROUP") return { proposals: [], refused: proposalPlaceRefusal };
      const asked = await reminders.askProposals(audience.scope, audience.owner.id, input.askedAt);
      return {
        proposals: asked.map(({ reminder, list }) => ({
          reminderId: reminder.id,
          title: reminder.title,
          ...(reminder.notes === null ? {} : { notes: reminder.notes }),
          list: list.name,
          ...(reminder.assigneeId === null ? {} : { assigneeId: reminder.assigneeId }),
          ...(reminder.dueDate === null ? {} : { dueDate: reminder.dueDate }),
          ...(reminder.dueTime === null ? {} : { dueTime: reminder.dueTime }),
        })),
      };
    }));

  server.registerTool("discard_proposals", {
    description:
      "Delete tasks proposed for the group when it can't be asked about them, as when Jarvix may not write there. Calling again changes nothing.",
    inputSchema: DiscardGroupProposalsInputSchema,
    outputSchema: DiscardProposalsOutputSchema,
  }, (input) =>
    sized(log, "discard_proposals", async () =>
    {
      const audience = callAudience();
      if (audience?.owner.kind !== "GROUP") return { discarded: [], refused: proposalPlaceRefusal };
      return {
        discarded: await reminders.discardProposals(audience.scope, [audience.owner], input.reminderIds),
      };
    }));

  server.registerTool("erase_person", {
    description:
      "A person was erased: their lists, routines, alerts, talk alerts, zone and group memberships leave, a Group's routine they created is paused, and Reminders others made lose only the link to them. Other people's and groups' lists stay. Calling again changes nothing.",
    inputSchema: ErasePersonInputSchema,
    outputSchema: ErasePersonOutputSchema,
  }, (input) =>
    sized(log, "erase_person", async () =>
    {
      await reminders.erasePerson(agentScope(), input.personId);
      return { erased: true as const };
    }));

  server.registerTool("erase_agent", {
    description:
      "An agent was deleted: every list, Reminder, routine, alert, talk alert, notice, zone and group member it holds leaves. Another agent's stay. Calling again changes nothing, so the platform repeats it until it is done.",
    inputSchema: EraseAgentInputSchema,
    outputSchema: EraseAgentOutputSchema,
  }, () =>
    sized(log, "erase_agent", async () =>
    {
      await reminders.eraseAgent(agentScope());
      return { erased: true as const };
    }));

  server.registerTool("erase_tenant", {
    description:
      "The last agent of the customer was erased: every list, Reminder, routine, alert, talk alert, notice, zone and group member of the customer leaves, whichever agent kept it. Another customer's stay. Calling again changes nothing, so the platform repeats it until it is done.",
    inputSchema: EraseTenantInputSchema,
    outputSchema: EraseTenantOutputSchema,
  }, () =>
    sized(log, "erase_tenant", async () =>
    {
      await reminders.eraseTenant({ platformId: caller.platformId, tenantId: caller.tenantId });
      return { erased: true as const };
    }));

  server.registerTool("erase_group", {
    description:
      "A group was deleted: the lists it owns leave with their Reminders and alerts, its routines too, and so do the members the platform told of it. Other people's and groups' lists stay. Calling again changes nothing.",
    inputSchema: EraseGroupInputSchema,
    outputSchema: EraseGroupOutputSchema,
  }, (input) =>
    sized(log, "erase_group", async () =>
    {
      await reminders.eraseGroup(agentScope(), input.groupId);
      return { erased: true as const };
    }));

  server.registerTool("complete_work_reminders", {
    description:
      "Complete the open Reminders of work that ended: the one Reminder whose delegation ended (reminderId), or every open Reminder of a case that ended (caseId). A Reminder the caller cannot see, or one already completed, is skipped, so a repeated call changes nothing. A recurring Reminder completes only this occurrence.",
    inputSchema: CompleteWorkRemindersInputSchema,
    outputSchema: CompleteWorkRemindersOutputSchema,
  }, (input) =>
  {
    const completed: string[] = [];
    return sized(
      log,
      "complete_work_reminders",
      async () =>
      {
        const audience = callAudience();
        if (audience === null) return { completed: [], refused: noPersonRefusal };
        const open = input.reminderId === null
          ? await reminders.find(audience.scope, audience.owners, {
            status: "OPEN",
            caseId: input.caseId ?? "",
          }, maximumFoundReminders)
          : [await reminders.read(audience.scope, audience.owners, input.reminderId)];
        // With no one acting (a group's work that ended), a group without members has no recipient and the service's zone counts.
        const actorId = audience.actorId ?? "";
        const recipients = (await reminders.recipients(audience.scope, audience.owners, actorId, timeZone))
          .filter((recipient) => recipient.recipientId !== "");
        const today = localMoment(now(), zoneOf(recipients, actorId, timeZone)).slice(0, 10);
        for (const entry of open)
        {
          if (
            entry === null || entry.reminder.completedAt !== null || entry.reminder.proposedAt !== null
          )
          {
            continue;
          }
          await reminders.complete(audience.scope, audience.owners, entry.reminder.id, today, recipients);
          completed.push(entry.reminder.id);
        }
        return { completed };
      },
      () => undefined,
      () => completed,
    );
  });

  server.registerTool("set_work_reminders_open", {
    description:
      "Tell whether the work of a case is going on, for the open Reminders linked to it: false when it closed without being resolved or merged into another, true when it reopened. The link stays, so work that reopens and is then resolved completes them; nothing is completed here. A Reminder the caller cannot see is skipped, and repeating a call changes nothing.",
    inputSchema: SetWorkRemindersOpenInputSchema,
    outputSchema: SetWorkRemindersOpenOutputSchema,
  }, (input) =>
    sized(log, "set_work_reminders_open", async () =>
    {
      const audience = callAudience();
      if (audience === null) return { changed: [], refused: noPersonRefusal };
      const open = await reminders.find(audience.scope, audience.owners, {
        status: "OPEN",
        caseId: input.caseId,
      }, maximumFoundReminders);
      const recipients = await workRecipients(audience, reminders, timeZone);
      const changed: string[] = [];
      for (const entry of open)
      {
        if (entry.reminder.caseOpen === input.open) continue;
        await reminders.save(
          audience.scope,
          audience.owners,
          entry.reminder.withWorkOpen(input.open),
          recipients,
        );
        changed.push(entry.reminder.id);
      }
      return { changed };
    }));

  server.registerTool("link_work_reminder", {
    description:
      "Link the work that was opened for an open Reminder to it, as going on. Repeating the same link changes nothing. A Reminder linked to another work that is still going on, a completed one, or one the caller cannot see is refused.",
    inputSchema: LinkWorkReminderInputSchema,
    outputSchema: LinkWorkReminderOutputSchema,
  }, (input) =>
    sized(log, "link_work_reminder", async () =>
    {
      const audience = callAudience();
      if (audience === null) return { status: "REFUSED" as const, code: "REMINDER_UNAVAILABLE" as const };
      const entry = await reminders.read(audience.scope, audience.owners, input.reminderId);
      if (entry === null || entry.reminder.completedAt !== null || entry.reminder.proposedAt !== null)
      {
        return { status: "REFUSED" as const, code: "REMINDER_UNAVAILABLE" as const };
      }
      const { reminder } = entry;
      // Work that already ended is replaced by the new one, as an update of the Reminder's case does in Jarvix.
      if (reminder.caseId !== null && reminder.caseId !== input.caseId && reminder.caseOpen)
      {
        return { status: "REFUSED" as const, code: "LINKED_TO_ANOTHER_WORK" as const };
      }
      if (reminder.caseId === input.caseId && reminder.caseOpen) return { status: "LINKED" as const };
      const recipients = await workRecipients(audience, reminders, timeZone);
      await reminders.save(audience.scope, audience.owners, reminder.withWork(input.caseId), recipients);
      return { status: "LINKED" as const };
    }));
}
