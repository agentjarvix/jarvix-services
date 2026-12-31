import type { ServerResponse } from "node:http";
import { z } from "zod";
import type { PlacesInLine } from "../../application/places-in-line.ts";
import { send } from "./browser-session-routes.ts";

/** The most requests one answer has; the next ones come by asking again after the last. */
export const usagePageSize = 1000;

const UsageQuerySchema = z.strictObject({
  from: z.iso.datetime({ offset: true }),
  to: z.iso.datetime({ offset: true }),
  after: z.uuid().optional(),
});

/**
 * The time of the machine of every request of a platform that ended in a period, whichever client asked for it. The
 * shape is the one every service answers its use in. `next` is there only while there may be more, to send as `after`.
 */
export async function answerUsage(
  places: PlacesInLine,
  platformId: string,
  query: URLSearchParams,
  response: ServerResponse,
): Promise<void>
{
  const parsed = UsageQuerySchema.safeParse(Object.fromEntries(query));
  if (!parsed.success)
  {
    send(response, 400, { code: "INVALID_REQUEST" });
    return;
  }
  const { from, to, after } = parsed.data;
  const period = { platformId, from: new Date(from), to: new Date(to), after };
  const finished = await places.finished(period, usagePageSize);
  const items = finished.map((request) => ({
    requestId: request.id,
    tenantId: request.tenantId,
    agentId: request.agentId,
    kind: "browser",
    machineSeconds: request.machineSeconds,
    finishedAt: request.endedAt,
  }));
  const last = finished.length === usagePageSize ? finished.at(-1) : undefined;
  send(response, 200, { items, ...(last === undefined ? {} : { next: last.id }) });
}
