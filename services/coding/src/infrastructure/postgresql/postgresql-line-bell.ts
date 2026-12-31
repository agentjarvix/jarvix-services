import pg from "pg";
import type { ILineBell } from "../../domain/repositories/line/i-line-bell.ts";
import { lineChannel } from "./postgresql-work-line.ts";

/**
 * Listens to the line on a connection of its own, which cannot be behind a pooler in transaction mode. When the
 * connection falls, the waits go on by time alone, and the next one connects again.
 */
export class PostgreSqlLineBell implements ILineBell
{
  private client: pg.Client | null = null;
  /** The line changed while nobody was waiting. */
  private rung = false;
  private wake: (() => void) | null = null;

  public constructor(
    private readonly connectionString: string,
    private readonly logError: (message: string, error: unknown) => void,
  )
  {}

  public async wait(milliseconds: number, signal: AbortSignal): Promise<void>
  {
    if (this.client === null) await this.listen();
    if (this.rung || signal.aborted)
    {
      this.rung = false;
      return;
    }
    await new Promise<void>((resolve) =>
    {
      const done = (): void =>
      {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        this.wake = null;
        this.rung = false;
        resolve();
      };
      const timer = setTimeout(done, milliseconds);
      signal.addEventListener("abort", done, { once: true });
      this.wake = done;
    });
  }

  public async close(): Promise<void>
  {
    const client = this.client;
    this.client = null;
    await client?.end();
  }

  private async listen(): Promise<void>
  {
    const client = new pg.Client({ connectionString: this.connectionString });
    const lost = (error: unknown): void =>
    {
      if (this.client === client) this.client = null;
      this.logError("The connection that listens to the line fell", error);
    };
    client.on("error", lost);
    client.on("notification", () =>
    {
      this.rung = true;
      this.wake?.();
    });
    try
    {
      await client.connect();
      await client.query(`LISTEN ${lineChannel}`);
      this.client = client;
      // Something may have changed before it was listening.
      this.rung = true;
    }
    catch (error)
    {
      lost(error);
      await client.end().catch(() => undefined);
    }
  }
}
