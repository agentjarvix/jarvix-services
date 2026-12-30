import { createAccessVerifier } from "@agentjarvix/sdk/access";
import pino from "pino";
import { Lane } from "../../domain/services/lane.ts";
import { ChromiumPageRenderer } from "../../infrastructure/browser/chromium-page-renderer.ts";
import { webBrowserHttpServer } from "../../infrastructure/mcp/web-browser-mcp-server.ts";

function requiredVariable(name: string): string
{
  const value = process.env[name]?.trim();
  if (value === undefined || value === "") throw new Error(`${name} is required`);
  return value;
}

function optionalVariable(name: string): string | undefined
{
  const value = process.env[name]?.trim();
  return value === undefined || value === "" ? undefined : value;
}

function positiveInteger(name: string, fallback: number): number
{
  const value = Number(optionalVariable(name) ?? fallback);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

/**
 * Answers the MCP door at /mcp, as a process of its own, with a browser that opens one page at a time per place. It
 * checks each access against the provider's keys and lets in only the clients it trusts. It runs until it is stopped.
 * More pages at once come from more pods, never from more places in one.
 */
export async function runServe(shutdown: AbortSignal): Promise<void>
{
  const logger = pino({ name: "web-browser", level: optionalVariable("LOG_LEVEL") ?? "info" });
  const sandbox = optionalVariable("WEB_BROWSER_SANDBOX") !== "off";
  const renderer = new ChromiumPageRenderer({ sandbox });
  const server = webBrowserHttpServer({
    verify: createAccessVerifier({
      issuer: requiredVariable("WEB_BROWSER_ACCESS_ISSUER"),
      audience: requiredVariable("WEB_BROWSER_ACCESS_AUDIENCE"),
      jwksUri: requiredVariable("WEB_BROWSER_ACCESS_JWKS_URI"),
    }),
    trustedClients: new Set(
      requiredVariable("WEB_BROWSER_TRUSTED_CLIENTS").split(",").map((client) => client.trim()),
    ),
    pages: {
      lanes: {
        CONVERSATION: new Lane(positiveInteger("WEB_BROWSER_CONVERSATION_PLACES", 3)),
        SITE: new Lane(positiveInteger("WEB_BROWSER_SITE_PLACES", 1)),
      },
      renderer,
      settings: {
        conversationMs: positiveInteger("WEB_BROWSER_CONVERSATION_SECONDS", 8) * 1000,
        siteMs: positiveInteger("WEB_BROWSER_SITE_SECONDS", 20) * 1000,
        maxBytes: positiveInteger("WEB_BROWSER_MAX_BYTES", 5 * 1024 * 1024),
      },
      log: (line) => logger.info(line, "page"),
      now: () => Date.now(),
    },
  });
  await new Promise<void>((resolve) => server.listen(positiveInteger("WEB_BROWSER_PORT", 3000), resolve));
  if (!sandbox) logger.warn("Chromium sandbox is off by WEB_BROWSER_SANDBOX; the pod is the boundary");
  logger.info("listening");
  await new Promise<void>((resolve) => shutdown.addEventListener("abort", () => resolve(), { once: true }));
  await new Promise<void>((resolve) =>
  {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  await renderer.close();
}
