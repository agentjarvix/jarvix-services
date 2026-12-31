import { ChromiumSessionEngine } from "../../src/infrastructure/browser/chromium-session-engine.ts";

/** Reads a page in a session, in a process started as the image starts the service, and writes it out. */
const [siteUrl = "", folder = "", sandbox = "on"] = process.argv.slice(2);
const engine = new ChromiumSessionEngine({
  sandbox: sandbox !== "off",
  maxPageChars: 200_000,
  maxMarkupBytes: 5 * 1024 * 1024,
  navigationMs: 10_000,
  folder,
  allowRequest: () => true,
});
const session = await engine.start();
try
{
  process.stdout.write(await session.start({ siteUrl, signIn: null }, new AbortController().signal));
}
finally
{
  await session.close();
}
