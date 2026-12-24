import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/** One tool result's size, logged for each call; `limited` when a query's result was cut at its limit. */
export interface ToolResultSize
{
  readonly tool: string;
  readonly bytes: number;
  readonly limited?: number;
}
export type ResultLog = (size: ToolResultSize) => void;

/**
 * Runs a tool, answers its result as structured content and text, and logs the size of what it answered, and the
 * number of items kept when `limited` says the result was cut. Never the text.
 */
export async function sized<T extends Record<string, unknown>>(
  log: ResultLog,
  tool: string,
  run: () => Promise<T>,
  limited: () => number | undefined = () => undefined,
): Promise<CallToolResult>
{
  const result = await run();
  const text = JSON.stringify(result);
  const cutAt = limited();
  log({ tool, bytes: Buffer.byteLength(text), ...(cutAt === undefined ? {} : { limited: cutAt }) });
  return { content: [{ type: "text", text }], structuredContent: result };
}
