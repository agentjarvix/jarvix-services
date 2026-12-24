/** The address of one database: its host, its port and its name. */
function location(url: string): string
{
  const parsed = new URL(url);
  const port = parsed.port === "" ? "5432" : parsed.port;
  return `${parsed.hostname.toLowerCase()}:${port}${parsed.pathname.replace(/\/+$/u, "")}`;
}

/**
 * Refuses a copy whose source and target are the same database: the same host, port and name. It runs before anything
 * is read or written, so the Jarvix the copy reads from is never the one it writes to.
 */
export function assertCopyTargetDiffersFromSource(sourceUrl: string, targetUrl: string): void
{
  if (location(sourceUrl) === location(targetUrl))
  {
    throw new Error(
      `The copy source and target are the same database (${
        location(targetUrl)
      }); give the target another host, port or database.`,
    );
  }
}
