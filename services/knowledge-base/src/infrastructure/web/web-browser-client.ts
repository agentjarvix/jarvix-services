import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import type { KnowledgeScope } from "../../domain/repositories/i-knowledge-repository.ts";

/** Which places of the Web Browser a page asks for: a person waits on one, the reading of a site does not. */
export type BrowserLane = "CONVERSATION" | "SITE";

/** Why the Web Browser did not give a page. */
export type BrowserFailure =
  | "BUSY"
  | "TOO_LARGE"
  | "NOT_PUBLIC"
  | "TIMEOUT"
  | "NOT_A_PAGE"
  | "CANNOT_OPEN"
  | "UNAVAILABLE";

export class BrowserRefusedError extends Error
{
  public constructor(public readonly failure: BrowserFailure, message: string)
  {
    super(message);
    this.name = "BrowserRefusedError";
  }
}

/** A page as the browser drew it: the address it ended at, what the site answered, and its HTML without scripts. */
export interface OpenedPage
{
  readonly finalAddress: string;
  readonly httpStatus: number;
  readonly contentType: string;
  readonly html: string;
}

/** The most text a page may come as: the browser's own 5 MB limit counts characters, and bytes of text are a little more. */
export const largestAnswerBytes = 6 * 1024 * 1024;

/** What the Web Browser answers when it opens a page; its tool says so in one text block. */
const OpenedPageSchema = z.strictObject({
  finalAddress: z.string().min(1),
  httpStatus: z.int(),
  contentType: z.string(),
  html: z.string(),
});

const RefusalSchema = z.strictObject({
  code: z.enum(["BUSY", "TOO_LARGE", "NOT_PUBLIC", "TIMEOUT", "NOT_A_PAGE", "CANNOT_OPEN"]),
  message: z.string(),
});

const TextBlockSchema = z.object({ type: z.literal("text"), text: z.string() });

export interface WebBrowserCallIdentity
{
  /** An access the Web Browser accepts; asked for on each request, so one that expires is renewed. */
  readonly accessToken: () => Promise<string>;
}

/**
 * The one way the Knowledge Base asks the Web Browser for a page, over the network: one MCP call to its one tool. The
 * connection is kept between pages, and one that failed is dropped. Each call says for which tenant the page is, so that
 * the browser serves the tenants in turns. With no free place the browser itself waits, within the time of the page.
 */
export class WebBrowserClient
{
  private connected: Promise<Client> | undefined;
  /** For whom the call in progress is: the connection is one for all the tenants, and its requests are made inside it. */
  private readonly asking = new AsyncLocalStorage<KnowledgeScope>();

  public constructor(private readonly endpoint: URL, private readonly identity: WebBrowserCallIdentity)
  {}

  private connect(): Promise<Client>
  {
    this.connected ??= (async () =>
    {
      const client = new Client(
        { name: "jarvix-knowledge-base", version: "0.1.0" },
        { versionNegotiation: { mode: "auto" } },
      );
      const transport = new StreamableHTTPClientTransport(this.endpoint, {
        fetch: async (input, init) =>
        {
          const headers = new Headers(init?.headers);
          headers.set("authorization", `Bearer ${await this.identity.accessToken()}`);
          const scope = this.asking.getStore();
          if (scope !== undefined)
          {
            headers.set("x-jarvix-platform", encodeURIComponent(scope.platformId));
            headers.set("x-jarvix-tenant", encodeURIComponent(scope.tenantId));
            // The reading of a source is of the whole tenant, and names no agent.
            if (scope.agentId !== undefined) headers.set("x-jarvix-agent", encodeURIComponent(scope.agentId));
          }
          return fetch(input, { ...init, headers });
        },
      });
      await client.connect(transport);
      return client;
    })();
    return this.connected;
  }

  /** A failed connection or call is dropped, so the next one opens a new connection. */
  private async drop(connecting: Promise<Client>): Promise<void>
  {
    if (this.connected === connecting) this.connected = undefined;
    await connecting.then((client) => client.close(), () => undefined);
  }

  private async ask(address: string, lane: BrowserLane, seconds: number | undefined): Promise<OpenedPage>
  {
    const connecting = this.connect();
    let result;
    try
    {
      const client = await connecting;
      result = await client.callTool({
        name: "open_page",
        arguments: { address, lane, ...(seconds === undefined ? {} : { seconds }) },
      });
    }
    catch (error)
    {
      await this.drop(connecting);
      throw new BrowserRefusedError("UNAVAILABLE", `The Web Browser could not be reached: ${String(error)}`);
    }
    const block = TextBlockSchema.safeParse(Array.isArray(result.content) ? result.content[0] : undefined);
    if (!block.success) throw new BrowserRefusedError("UNAVAILABLE", "The Web Browser gave no text");
    if (block.data.text.length > largestAnswerBytes)
    {
      throw new BrowserRefusedError("TOO_LARGE", "The page came larger than what is read");
    }
    let body: unknown;
    try
    {
      body = JSON.parse(block.data.text);
    }
    catch
    {
      throw new BrowserRefusedError("UNAVAILABLE", "The Web Browser gave something that is not JSON");
    }
    if (result.isError === true)
    {
      const refusal = RefusalSchema.safeParse(body);
      if (!refusal.success)
      {
        throw new BrowserRefusedError("UNAVAILABLE", "The Web Browser refused with no reason");
      }
      throw new BrowserRefusedError(refusal.data.code, refusal.data.message);
    }
    const page = OpenedPageSchema.safeParse(body);
    if (!page.success)
    {
      throw new BrowserRefusedError("UNAVAILABLE", "The Web Browser gave a page of another shape");
    }
    return page.data;
  }

  /** Opens one page for a tenant. `BUSY` means that no place came free within the time of the page. */
  public openPage(
    scope: KnowledgeScope,
    address: string,
    lane: BrowserLane,
    seconds?: number,
  ): Promise<OpenedPage>
  {
    return this.asking.run(scope, () => this.ask(address, lane, seconds));
  }

  public async close(): Promise<void>
  {
    const connecting = this.connected;
    this.connected = undefined;
    if (connecting !== undefined) await connecting.then((client) => client.close(), () => undefined);
  }
}
