import { readFile } from "node:fs/promises";
import { z } from "zod";
import { ExternalIdSchema } from "../../domain/services/reminder/external-id.ts";
import { deliverReminderEvent, type ReminderNoticeSender } from "./reminder-notice-delivery.ts";

/**
 * Where each platform receives its notices: its URL, and the path of the file that holds its webhook secret, or
 * two secrets separated by a space, newest first. The deployment mounts that file from where it keeps secrets; no
 * secret is written in the configuration or in the code.
 */
const ReminderNoticeTargetsSchema = z.record(
  ExternalIdSchema,
  z.strictObject({ url: z.url(), secretsFile: z.string().min(1) }),
);
export type ReminderNoticeTargets = z.infer<typeof ReminderNoticeTargetsSchema>;

/** Reads the targets from the JSON file the deployment mounts: an object from platform id to its target. */
export async function readReminderNoticeTargets(path: string): Promise<ReminderNoticeTargets>
{
  return ReminderNoticeTargetsSchema.parse(JSON.parse(await readFile(path, "utf8")));
}

/**
 * The URLs the deployment allows over http at a private address, from a comma-separated list; empty when there is
 * none. An entry that is not a URL is an error, so a mistake stops the process at its start.
 */
export function readWebhookInternalUrls(value: string | undefined): readonly string[]
{
  const entries = (value ?? "").split(",").map((entry) => entry.trim()).filter((entry) => entry !== "");
  for (const entry of entries)
  {
    if (!URL.canParse(entry))
    {
      throw new Error(`WEBHOOK_INTERNAL_URLS has an entry that is not a URL: ${entry}`);
    }
  }
  return entries;
}

/**
 * How to tell one platform, or null when no target is configured for it. The secret is read from its file at each
 * attempt, so a rotated secret is used without a restart.
 */
export function reminderNoticeSenderFor(
  targets: ReminderNoticeTargets,
  platformId: string,
  internalUrls: readonly string[] = [],
): ReminderNoticeSender | null
{
  const target = targets[platformId];
  if (target === undefined) return null;
  return async (notice, now) =>
    deliverReminderEvent(
      { url: target.url, secrets: (await readFile(target.secretsFile, "utf8")).trim(), internalUrls },
      notice,
      now,
    );
}
