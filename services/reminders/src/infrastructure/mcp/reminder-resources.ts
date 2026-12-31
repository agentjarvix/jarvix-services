import type { McpServer } from "@modelcontextprotocol/server";
import { reporting } from "../sentry/error-reports.ts";
import type { ReminderToolDependencies } from "./reminder-tools.ts";
import type { ReminderAudience } from "./reminders-audience.ts";

/** A resource is at most this many characters, so that what the Runtime puts in a run never grows without bound. */
const maximumResourceCharacters = 32_000;
/** As many open reminders as a query returns. */
const maximumOpenItems = 50;
const runs = { "jarvix/runs": ["CAPTURE"] };

/** What a resource says, cut from the end until its text fits, and marked when it was cut. */
function fitted(key: string, items: readonly unknown[]): string
{
  for (let kept = items.length; kept >= 0; kept -= 1)
  {
    const text = JSON.stringify({
      [key]: items.slice(0, kept),
      ...(kept < items.length ? { truncated: true } : {}),
    });
    if (text.length <= maximumResourceCharacters) return text;
  }
  return JSON.stringify({ [key]: [], truncated: true });
}

/**
 * What a capture run reads before it works: the caller's open reminders, with the id `complete_reminder` takes, the
 * proposals that wait for a yes, and their lists. Only that person's or group's, as the tools see them.
 */
export function registerReminderResources(
  server: McpServer,
  audience: ReminderAudience | null,
  dependencies: ReminderToolDependencies,
): void
{
  const { reminders } = dependencies;

  server.registerResource("open_items", "reminders://open_items", {
    title: "Open reminders",
    description: "The open reminders of this person or group, each with its id and title.",
    mimeType: "application/json",
    _meta: runs,
  }, (uri) =>
    reporting({ resource: "open_items" }, async () =>
    {
      const found = audience === null
        ? []
        : await reminders.find(audience.scope, audience.owners, { status: "OPEN" }, maximumOpenItems);
      const items = found.map((entry) => ({ id: entry.reminder.id, title: entry.reminder.title }));
      return { contents: [{ uri: uri.href, mimeType: "application/json", text: fitted("items", items) }] };
    }));

  server.registerResource("proposed_items", "reminders://proposed_items", {
    title: "Proposed reminders",
    description:
      "The tasks heard in this group that wait for its yes, each with its id and title, and whether the group was already asked about it.",
    mimeType: "application/json",
    _meta: runs,
  }, (uri) =>
    reporting({ resource: "proposed_items" }, async () =>
    {
      const found = audience === null
        ? []
        : await reminders.find(audience.scope, audience.owners, { status: "PROPOSED" }, maximumOpenItems);
      const items = found.map((entry) => ({
        id: entry.reminder.id,
        title: entry.reminder.title,
        asked: entry.reminder.proposalAskedAt !== null,
      }));
      return { contents: [{ uri: uri.href, mimeType: "application/json", text: fitted("items", items) }] };
    }));

  server.registerResource("lists", "reminders://lists", {
    title: "Reminder lists",
    description: "The reminder lists of this person or group, each with its id and name.",
    mimeType: "application/json",
    _meta: runs,
  }, (uri) =>
    reporting({ resource: "lists" }, async () =>
    {
      const found = audience === null ? [] : await reminders.lists(audience.scope, audience.owners);
      const lists = found.map((list) => ({ id: list.id, name: list.name }));
      return { contents: [{ uri: uri.href, mimeType: "application/json", text: fitted("lists", lists) }] };
    }));
}
