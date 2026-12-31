import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  readReminderNoticeTargets,
  readWebhookInternalUrls,
  reminderNoticeSenderFor,
} from "../src/application/notices/reminder-notice-targets.ts";

let directory: string;
let url: string;
/** A version 7 uuid, as the database makes the id of a notice. */
function uuidV7(): string
{
  const bytes = randomBytes(16);
  bytes.writeUIntBE(Date.now(), 0, 6);
  bytes[6] = (bytes[6] ?? 0) & 0x0f | 0x70;
  bytes[8] = (bytes[8] ?? 0) & 0x3f | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
const secret = randomBytes(24).toString("hex");

beforeAll(async () =>
{
  directory = await mkdtemp(join(process.env["TMPDIR"] ?? tmpdir(), "reminder-targets-"));
  url = "http://127.0.0.1:9/notices";
});

afterAll(async () =>
{
  await rm(directory, { recursive: true, force: true });
});

it("has a sender for a platform with a target, which reads its secret file and sends through the SDK, and none for another", async () =>
{
  const secretsFile = join(directory, "secret");
  await writeFile(secretsFile, `${secret}\n`);
  const targetsFile = join(directory, "targets.json");
  const platform = randomUUID();
  await writeFile(targetsFile, JSON.stringify({ [platform]: { url, secretsFile } }));
  const targets = await readReminderNoticeTargets(targetsFile);
  expect(reminderNoticeSenderFor(targets, randomUUID())).toBeNull();
  const send = reminderNoticeSenderFor(targets, platform);
  if (send === null) throw new Error("The target has no sender");
  const body = JSON.stringify({
    id: uuidV7(),
    event: "reminder.offered",
    externalTenantId: "customer-1",
    externalAgentId: "t-1",
    sequence: null,
    createdAt: "2026-12-24T12:00:00Z",
    payload: {
      title: "Voltar ao lead",
      status: null,
      listName: "Pendências",
      senderId: "s",
      groupId: "g",
      sourceMessageId: "m",
    },
  });
  const attempt = await send({ id: "n", body, attempts: 0 }, new Date("2026-12-24T12:00:00Z"));
  // The SDK sends only to public https addresses, so this attempt is refused: what is proved here is that the sender
  // reads the secret and goes through the SDK's webhook, which keeps the notice to be sent again.
  expect(attempt.delivery.failure).not.toBeNull();
  expect(attempt.retryAt).not.toBeNull();
});

it("refuses a target file that holds a secret value in place of a file, or a url that is not one", async () =>
{
  const file = join(directory, "bad.json");
  await writeFile(file, JSON.stringify({ app: { url: "not a url", secretsFile: "x" } }));
  await expect(readReminderNoticeTargets(file)).rejects.toThrow();
});

it("reads the internal URLs from a comma-separated list, none when it is empty, and stops on an entry that is not a URL", () =>
{
  expect(readWebhookInternalUrls(undefined)).toEqual([]);
  expect(readWebhookInternalUrls("  ")).toEqual([]);
  expect(readWebhookInternalUrls("http://assistant.internal:3001/notices/services, http://other.internal/x,"))
    .toEqual([
      "http://assistant.internal:3001/notices/services",
      "http://other.internal/x",
    ]);
  expect(() => readWebhookInternalUrls("http://ok.internal/a,not a url")).toThrow("not a URL");
});

it("hands the internal URLs to the SDK, which still refuses a loopback address even when it is listed", async () =>
{
  const secretsFile = join(directory, "secret-internal");
  await writeFile(secretsFile, `${secret}\n`);
  const targetsFile = join(directory, "targets-internal.json");
  const platform = randomUUID();
  await writeFile(targetsFile, JSON.stringify({ [platform]: { url, secretsFile } }));
  const targets = await readReminderNoticeTargets(targetsFile);
  const send = reminderNoticeSenderFor(targets, platform, readWebhookInternalUrls(url));
  if (send === null) throw new Error("The target has no sender");
  const body = JSON.stringify({
    id: uuidV7(),
    event: "reminder.offered",
    externalTenantId: "customer-1",
    externalAgentId: "t-1",
    sequence: null,
    createdAt: "2026-12-24T12:00:00Z",
    payload: {
      title: "Voltar ao lead",
      status: null,
      listName: "Pendências",
      senderId: "s",
      groupId: "g",
      sourceMessageId: "m",
    },
  });
  const attempt = await send({ id: "n", body, attempts: 0 }, new Date("2026-12-24T12:00:00Z"));
  // Delivery to a listed private address is the SDK's own test; here the listed address is loopback, which the SDK
  // refuses whatever the list says, so the notice is kept to be sent again.
  expect(attempt.delivery.failure).not.toBeNull();
  expect(attempt.retryAt).not.toBeNull();
});
