/**
 * What each wrapped failure carries, outermost first, for a log line: Mastra wraps a step's original failure in its own
 * error, and a serialized error is a plain object, so the logger's error serializer cannot be relied on to show it.
 */
export function causeChain(error: unknown): readonly string[]
{
  const messages: string[] = [];
  let current: unknown = error;
  while (current !== undefined && current !== null && messages.length < 8)
  {
    if (typeof current !== "object")
    {
      messages.push(typeof current === "string" ? current : `[${typeof current}]`);
      break;
    }
    const name = "name" in current && typeof current.name === "string" ? current.name : "Error";
    const message = "message" in current && typeof current.message === "string" ? current.message : "";
    messages.push(`${name}: ${message}`);
    current = "cause" in current ? current.cause : undefined;
  }
  return messages;
}
