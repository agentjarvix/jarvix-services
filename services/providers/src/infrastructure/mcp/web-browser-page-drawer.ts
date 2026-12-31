import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import type { WebPageCaller } from "../../domain/repositories/provider/i-web-search.ts";
import type { DrawnText, NotDrawn, PageDrawer } from "../web-search/drawn-page.ts";

const OpenedPageSchema = z.object({ httpStatus: z.int(), text: z.string() });
const RefusalSchema = z.object({ code: z.string() });
const TextBlockSchema = z.object({ type: z.literal("text"), text: z.string() });

/**
 * Asks the Web Browser service for a page of a conversation, over the network. The connection is one for all the
 * tenants, and each call says for which one it is, so that the service serves them in turns.
 */
export class WebBrowserPageDrawer implements PageDrawer
{
  private connected: Promise<Client> | undefined;
  private readonly calls = new Set<Promise<unknown>>();
  private readonly asking = new AsyncLocalStorage<WebPageCaller>();

  /** The access is asked for on each request, so one that expires is renewed. */
  constructor(private readonly endpoint: URL, private readonly accessToken: () => Promise<string>)
  {}

  private connect(): Promise<Client>
  {
    if (this.connected !== undefined) return this.connected;
    const connecting = this.open();
    this.connected = connecting;
    // Also when it fails after every page that waited for it gave up.
    connecting.catch(() => this.drop(connecting));
    return connecting;
  }

  private async open(): Promise<Client>
  {
    const client = new Client(
      { name: "jarvix-providers", version: "0.1.0" },
      { versionNegotiation: { mode: "auto" } },
    );
    const transport = new StreamableHTTPClientTransport(this.endpoint, {
      fetch: async (input, init) =>
      {
        const headers = new Headers(init?.headers);
        headers.set("authorization", `Bearer ${await this.accessToken()}`);
        const caller = this.asking.getStore();
        if (caller !== undefined)
        {
          headers.set("x-jarvix-platform", encodeURIComponent(caller.platformId));
          headers.set("x-jarvix-tenant", encodeURIComponent(caller.tenantId));
          headers.set("x-jarvix-agent", encodeURIComponent(caller.agentId));
        }
        return fetch(input, { ...init, headers });
      },
    });
    await client.connect(transport);
    return client;
  }

  /** The next page connects again; the pages still on the old connection end before it is closed. */
  private drop(connecting: Promise<Client>): void
  {
    if (this.connected !== connecting) return;
    this.connected = undefined;
    void Promise.allSettled([...this.calls])
      .then(() => connecting).then((client) => client.close()).catch(() => undefined);
  }

  private async call(address: string, timeoutMs: number, signal: AbortSignal)
  {
    const connecting = this.connect();
    try
    {
      const client = await connecting;
      return await client.callTool(
        {
          name: "open_page",
          arguments: {
            address,
            lane: "CONVERSATION",
            seconds: Math.max(1, Math.floor(timeoutMs / 1000)),
            format: "TEXT",
          },
        },
        { signal },
      );
    }
    catch (error)
    {
      // A page that took too long says nothing about the connection, which goes on for the next one.
      if (!signal.aborted) this.drop(connecting);
      throw error;
    }
  }

  private async ask(address: string, timeoutMs: number, signal: AbortSignal): Promise<DrawnText | NotDrawn>
  {
    const calling = this.call(address, timeoutMs, signal);
    this.calls.add(calling);
    const result = await calling.finally(() => this.calls.delete(calling));
    const block = TextBlockSchema.parse(Array.isArray(result.content) ? result.content[0] : undefined);
    const body: unknown = JSON.parse(block.text);
    if (result.isError === true)
    {
      const { code } = RefusalSchema.parse(body);
      return { status: code === "BUSY" || code === "TIMEOUT" ? code : "REFUSED" };
    }
    const page = OpenedPageSchema.parse(body);
    // The page of an error or of a block of the site is not the page that was asked for.
    if (page.httpStatus < 200 || page.httpStatus >= 300) return { status: "REFUSED" };
    return { status: "DRAWN", text: page.text };
  }

  async draw(address: string, caller: WebPageCaller, timeoutMs: number): Promise<DrawnText | NotDrawn>
  {
    const signal = AbortSignal.timeout(timeoutMs);
    // Connecting and asking for the access don't take the signal, so the time is also counted here.
    const passed = new Promise<NotDrawn>((resolve) =>
      signal.addEventListener("abort", () => resolve({ status: "TIMEOUT" }), { once: true })
    );
    const asked = this.asking.run(caller, () => this.ask(address, timeoutMs, signal));
    const answered = asked.catch((): NotDrawn => ({ status: signal.aborted ? "TIMEOUT" : "DOWN" }));
    return Promise.race([answered, passed]);
  }

  async close(): Promise<void>
  {
    const connecting = this.connected;
    this.connected = undefined;
    if (connecting !== undefined) await connecting.then((client) => client.close(), () => undefined);
  }
}
