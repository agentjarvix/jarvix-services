/**
 * The name of each wrapped failure, outermost first, for a log line: a failure is often wrapped by the code that caught
 * it, and a serialized error is a plain object, so the logger's error serializer cannot be relied on to show it. Only
 * names: a failure's text can carry what a provider or a request said, such as a phone number, which never goes to a log.
 */
export function causeChain(error: unknown): readonly string[]
{
  const names: string[] = [];
  let current: unknown = error;
  while (current !== undefined && current !== null && names.length < 8)
  {
    names.push(errorName(current));
    if (typeof current !== "object") break;
    current = "cause" in current ? current.cause : undefined;
  }
  return names;
}

/** The failure's name for a log line, never its text. */
export function errorName(error: unknown): string
{
  if (typeof error === "object" && error !== null)
  {
    return "name" in error && typeof error.name === "string" ? error.name : "Error";
  }
  return `[${typeof error}]`;
}
