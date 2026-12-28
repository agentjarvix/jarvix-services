import type { CallToolResult } from "@modelcontextprotocol/server";

/** One tool result's size, logged for each call, and how many passages it carried; never their text. */
export interface ToolResultSize
{
  readonly tool: string;
  readonly bytes: number;
  readonly passages?: number;
}
export type ResultLog = (size: ToolResultSize) => void;

/** Runs a tool, answers its result as structured content and text, and logs the size of what it answered. */
export async function sized<T extends Record<string, unknown>>(
  log: ResultLog,
  tool: string,
  run: () => Promise<T>,
  passages: (result: T) => number | undefined = () => undefined,
): Promise<CallToolResult>
{
  const result = await run();
  const text = JSON.stringify(result);
  const count = passages(result);
  log({ tool, bytes: Buffer.byteLength(text), ...(count === undefined ? {} : { passages: count }) });
  return { content: [{ type: "text", text }], structuredContent: result };
}
