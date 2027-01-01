import { type Browser, chromium } from "playwright-core";

/** Who is reading, the same for every reader of Jarvix: its name and the page that explains it. */
export const agentToken = "(compatible; JarvixAgent/1.0; +https://agentjarvix.com/agent)";

/**
 * The name a browser says to the sites: its own, with the version that is really running, and then that it is the agent
 * of Jarvix. Only the word `HeadlessChrome` goes: the engine is Chrome's, and the token says openly that it is an agent.
 */
export async function browserName(browser: Browser): Promise<string>
{
  const session = await browser.newBrowserCDPSession();
  try
  {
    const { userAgent } = await session.send("Browser.getVersion");
    return `${userAgent.replace("HeadlessChrome/", "Chrome/")} ${agentToken}`;
  }
  finally
  {
    await session.detach();
  }
}

/**
 * The names a browser lists in its `sec-ch-ua` headers, without `HeadlessChrome`, so that they agree with the name above:
 * what is left is Chromium and its version, which is what runs. Any other header is given back as it is.
 */
export function listedNames(header: string, value: string): string
{
  return /^sec-ch-ua/iu.test(header) && value.includes("HeadlessChrome")
    ? value.split(/,\s*(?=")/u).filter((name) => !name.startsWith("\"HeadlessChrome\"")).join(", ")
    : value;
}

let installed: Promise<string> | null = null;

/**
 * The name of the browser that is installed, for one that must be told its name before it starts. It is asked once for
 * the whole process, from a browser that opens no page, and again only if that failed.
 */
export function installedBrowserName(sandbox: boolean): Promise<string>
{
  installed ??= (async () =>
  {
    const browser = await chromium.launch({ chromiumSandbox: sandbox });
    try
    {
      return await browserName(browser);
    }
    finally
    {
      await browser.close();
    }
  })().catch((error: unknown) =>
  {
    installed = null;
    throw error;
  });
  return installed;
}
