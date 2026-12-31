import { createAccessVerifier } from "@agentjarvix/sdk/access";
import { randomUUID } from "node:crypto";
import pino from "pino";
import { Lane } from "../../domain/services/lane.ts";
import { addressRules } from "../../domain/services/request-address.ts";
import { ChromiumPageRenderer } from "../../infrastructure/browser/chromium-page-renderer.ts";
import { ChromiumSessionEngine } from "../../infrastructure/browser/chromium-session-engine.ts";
import { webBrowserHttpServer } from "../../infrastructure/mcp/web-browser-mcp-server.ts";
import { BrowserSessions } from "../browser-sessions.ts";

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
 * Answers the MCP door at /mcp, as a process of its own, with a browser that opens one page at a time per place, and the
 * sessions of signed-in people at /sessions, each in a browser of its own, when the pod knows its own address. It checks
 * each access against the provider's keys and lets in only the clients it trusts. It runs until it is stopped; once it is
 * told to stop it takes no new session, answers 503 at /ready, and waits for the sessions it holds to end. More pages
 * and sessions at once come from more pods, never from more places in one.
 */
export async function runServe(shutdown: AbortSignal): Promise<void>
{
  const logger = pino({ name: "web-browser", level: optionalVariable("LOG_LEVEL") ?? "info" });
  const sandbox = optionalVariable("WEB_BROWSER_SANDBOX") !== "off";
  const port = positiveInteger("WEB_BROWSER_PORT", 3000);
  // Only a test that serves its own site sets this; a manifest never does.
  const rules = addressRules(optionalVariable("WEB_BROWSER_TEST_ALLOW_ORIGIN"));
  const renderer = new ChromiumPageRenderer({ sandbox, allowRequest: rules.allowRequest });
  const podIp = optionalVariable("POD_IP");
  const sessions = podIp === undefined ? undefined : new BrowserSessions({
    engine: new ChromiumSessionEngine({
      sandbox,
      maxPageChars: positiveInteger("WEB_BROWSER_SESSION_PAGE_CHARS", 200_000),
      navigationMs: positiveInteger("WEB_BROWSER_SESSION_NAVIGATION_SECONDS", 15) * 1000,
      allowRequest: rules.allowRequest,
    }),
    places: new Lane(positiveInteger("WEB_BROWSER_SESSION_PLACES", 6)),
    settings: {
      pod: `${podIp}:${String(port)}`,
      totalMs: positiveInteger("WEB_BROWSER_SESSION_TOTAL_SECONDS", 300) * 1000,
      idleMs: positiveInteger("WEB_BROWSER_SESSION_IDLE_SECONDS", 60) * 1000,
      actionMs: positiveInteger("WEB_BROWSER_SESSION_ACTION_SECONDS", 30) * 1000,
    },
    log: (line) => logger.info(line, "session"),
    now: () => Date.now(),
    newId: () => randomUUID(),
    isSiteAllowed: rules.isSiteAllowed,
  });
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
    ...(sessions === undefined ? {} : { sessions }),
  });
  await new Promise<void>((resolve) => server.listen(port, resolve));
  if (!sandbox) logger.warn("Chromium sandbox is off by WEB_BROWSER_SANDBOX; the pod is the boundary");
  if (sessions === undefined) logger.info("sessions are off: POD_IP is not set");
  const sweeper = setInterval(() => void sessions?.sweep(), 5000);
  logger.info("listening");
  await new Promise<void>((resolve) => shutdown.addEventListener("abort", () => resolve(), { once: true }));
  clearInterval(sweeper);
  if (sessions !== undefined)
  {
    // Not ready from now on, no new session, and the ones that are open end by their own limits.
    sessions.leave();
    const drainUntil = Date.now() + positiveInteger("WEB_BROWSER_DRAIN_SECONDS", 320) * 1000;
    while (sessions.count > 0 && Date.now() < drainUntil)
    {
      await sessions.sweep();
      await new Promise<void>((resolve) => setTimeout(resolve, 1000));
    }
    await sessions.closeAll();
  }
  await new Promise<void>((resolve) =>
  {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  await renderer.close();
}
