import type { CallToolResult } from "@modelcontextprotocol/server";
import { reporting } from "../sentry/error-reports.ts";

/** One tool result's size, logged for each call; `limited` when a query's result was cut at its limit. */
export interface ToolResultSize
{
  readonly tool: string;
  readonly bytes: number;
  readonly limited?: number;
  /** The ids of the Reminders a call completed, so a completion can be traced; never their content. */
  readonly completed?: readonly string[];
}
export type ResultLog = (size: ToolResultSize) => void;

/**
 * Runs a tool, answers its result as structured content and text, and logs the size of what it answered, and the
 * number of items kept when `limited` says the result was cut, and the ids `completed` names. Never the text.
 */
export async function sized<T extends Record<string, unknown>>(
  log: ResultLog,
  tool: string,
  run: () => Promise<T>,
  limited: () => number | undefined = () => undefined,
  completed: () => readonly string[] | undefined = () => undefined,
): Promise<CallToolResult>
{
  const result = await reporting({ tool }, run);
  const text = JSON.stringify(result);
  const cutAt = limited();
  const completedIds = completed();
  log({
    tool,
    bytes: Buffer.byteLength(text),
    ...(cutAt === undefined ? {} : { limited: cutAt }),
    ...(completedIds === undefined ? {} : { completed: completedIds }),
  });
  return { content: [{ type: "text", text }], structuredContent: result };
}
