import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/** One tool result's size, logged for each call. */
export interface ToolResultSize
{
  readonly tool: string;
  readonly bytes: number;
}
export type ResultLog = (size: ToolResultSize) => void;

/** Runs a tool, answers its result as structured content and text, and logs the size of what it answered. */
export async function sized<T extends Record<string, unknown>>(
  log: ResultLog,
  tool: string,
  run: () => Promise<T>,
): Promise<CallToolResult>
{
  const result = await run();
  const text = JSON.stringify(result);
  log({ tool, bytes: Buffer.byteLength(text) });
  return { content: [{ type: "text", text }], structuredContent: result };
}
