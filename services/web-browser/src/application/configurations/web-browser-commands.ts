import { createAccessVerifier } from "@agentjarvix/sdk/access";
import { randomUUID } from "node:crypto";
import pino from "pino";
import { Lane } from "../../domain/services/lane.ts";
import { addressRules } from "../../domain/services/request-address.ts";
import { ChromiumPageRenderer } from "../../infrastructure/browser/chromium-page-renderer.ts";
import { ChromiumSessionEngine } from "../../infrastructure/browser/chromium-session-engine.ts";
import { webBrowserHttpServer } from "../../infrastructure/mcp/web-browser-mcp-server.ts";
import { PostgreSqlBrowserLine } from "../../infrastructure/postgresql/postgresql-browser-line.ts";
import { readPublicPage } from "../../infrastructure/web/public-page-reader.ts";
import { BrowserSessions } from "../browser-sessions.ts";
import { PlacesInLine } from "../places-in-line.ts";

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
 * told to stop it takes no new session, answers 503 at /ready, and waits for the sessions it holds to end. Who gets a
 * place is decided by one line in the database, shared by every pod: more pods give more places, with no other change.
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
  const failed = (error: unknown): void => logger.error({ error }, "the line failed");
  const line = new PostgreSqlBrowserLine({
    connectionString: requiredVariable("WEB_BROWSER_DATABASE_URL"),
    deadAfterSeconds: positiveInteger("WEB_BROWSER_DEAD_POD_SECONDS", 30),
    keepDays: positiveInteger("WEB_BROWSER_LINE_KEEP_DAYS", 90),
    failed,
  });
  const places = new PlacesInLine({
    line,
    // Without an address this pod only opens the pages it is asked for, and only needs a name of its own.
    pod: podIp === undefined ? randomUUID() : `${podIp}:${String(port)}`,
    places: {
      CONVERSATION: new Lane(positiveInteger("WEB_BROWSER_CONVERSATION_PLACES", 3)),
      SITE: new Lane(positiveInteger("WEB_BROWSER_SITE_PLACES", 1)),
      SESSION: new Lane(positiveInteger("WEB_BROWSER_SESSION_PLACES", 6)),
    },
    mosts: {
      tenantMost: positiveInteger("WEB_BROWSER_TENANT_MOST", 3),
      personMost: positiveInteger("WEB_BROWSER_PERSON_MOST", 1),
    },
    newId: () => randomUUID(),
    failed,
  });
  const maxBytes = positiveInteger("WEB_BROWSER_MAX_BYTES", 5 * 1024 * 1024);
  const sessionTotalSeconds = positiveInteger("WEB_BROWSER_SESSION_TOTAL_SECONDS", 1200);
  const sessions = podIp === undefined ? undefined : new BrowserSessions({
    engine: new ChromiumSessionEngine({
      sandbox,
      maxPageChars: positiveInteger("WEB_BROWSER_SESSION_PAGE_CHARS", 200_000),
      maxMarkupBytes: maxBytes,
      navigationMs: positiveInteger("WEB_BROWSER_SESSION_NAVIGATION_SECONDS", 15) * 1000,
      allowRequest: rules.allowRequest,
    }),
    places,
    settings: {
      totalMs: sessionTotalSeconds * 1000,
      idleMs: positiveInteger("WEB_BROWSER_SESSION_IDLE_SECONDS", 180) * 1000,
      waitMs: positiveInteger("WEB_BROWSER_SESSION_WAIT_SECONDS", 240) * 1000,
      actionMs: positiveInteger("WEB_BROWSER_SESSION_ACTION_SECONDS", 30) * 1000,
      maxPages: positiveInteger("WEB_BROWSER_SESSION_PAGES", 50),
    },
    log: (line) => logger.info(line, "session"),
    now: () => Date.now(),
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
      places,
      renderer,
      settings: {
        conversationMs: positiveInteger("WEB_BROWSER_CONVERSATION_SECONDS", 8) * 1000,
        siteMs: positiveInteger("WEB_BROWSER_SITE_SECONDS", 20) * 1000,
        maxBytes,
      },
      log: (line) => logger.info(line, "page"),
      now: () => Date.now(),
    },
    reading: {
      read: readPublicPage,
      log: (line) => logger.info(line, "read"),
      now: () => Date.now(),
    },
    ...(sessions === undefined ? {} : { sessions }),
  });
  await new Promise<void>((resolve) => server.listen(port, resolve));
  if (!sandbox) logger.warn("Chromium sandbox is off by WEB_BROWSER_SANDBOX; the pod is the boundary");
  if (sessions === undefined) logger.info("sessions are off: POD_IP is not set");
  line.listen(() => void places.serve());
  // A notice may be lost, so each pod also looks by itself.
  const looking = setInterval(() => void places.serve(), 2000);
  const sweeper = setInterval(() =>
  {
    void sessions?.sweep();
    void places.keepAlive();
  }, 5000);
  logger.info("listening");
  await new Promise<void>((resolve) => shutdown.addEventListener("abort", () => resolve(), { once: true }));
  if (sessions !== undefined)
  {
    // Not ready from now on, no new session, and the ones that are open end by their own limits.
    sessions.leave();
    const drainUntil = Date.now()
      + positiveInteger("WEB_BROWSER_DRAIN_SECONDS", sessionTotalSeconds + 60) * 1000;
    while (places.open > 0 && Date.now() < drainUntil)
    {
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
  clearInterval(looking);
  clearInterval(sweeper);
  await line.close();
}
