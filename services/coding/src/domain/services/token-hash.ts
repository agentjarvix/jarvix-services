import { createHash } from "node:crypto";

/** What is kept of a token: enough to know it when it comes back, and not to use it. */
export function tokenHash(token: string): string
{
  return createHash("sha256").update(token).digest("hex");
}
