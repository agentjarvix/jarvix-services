import { createServer, type ServerResponse } from "node:http";

interface DeferredWrite
{
  readonly method: string;
  readonly path: string;
  readonly body: Buffer;
  readonly response: ServerResponse;
}

export interface DeferredWriteProxy
{
  readonly node: string;
  heldCount(): number;
  rejectBulk(status: number): void;
  release(): Promise<void>;
  stop(): Promise<void>;
}

/** Complete protocol rejection fixture: no action is forwarded or committed. */
export function bulkRejectionResponse(body: string, status: number): Response
{
  const lines = body.trim().split("\n");
  if (lines.length === 0 || lines.length % 2 !== 0) throw new Error("Invalid bulk fixture body");
  const items = lines.filter((_, index) => index % 2 === 0).map((line) =>
  {
    const value: unknown = JSON.parse(line);
    if (typeof value !== "object" || value === null) throw new Error("Invalid bulk fixture action");
    const action = "create" in value ? "create" : "index" in value ? "index" : null;
    const metadata: unknown = action === "create" && "create" in value
      ? value.create
      : action === "index" && "index" in value
      ? value.index
      : null;
    if (
      action === null || typeof metadata !== "object" || metadata === null
      || !("_index" in metadata) || typeof metadata._index !== "string"
      || !("_id" in metadata) || typeof metadata._id !== "string"
    )
    {
      throw new Error("Invalid bulk fixture identity");
    }
    return {
      [action]: {
        _index: metadata._index,
        _id: metadata._id,
        status,
        error: { type: "fixture_explicit_rejection", reason: "All actions rejected without mutation" },
      },
    };
  });
  return Response.json({ errors: true, items });
}

/** A transport fault barrier; every forwarded request still uses real Elasticsearch. */
export async function startDeferredWriteProxy(target: string, holdBulk = false): Promise<DeferredWriteProxy>
{
  const held: DeferredWrite[] = [];
  let firstProviderId: string | undefined;
  let released = false;
  let count = 0;
  let rejectionStatus: number | undefined;
  const forward = async (write: DeferredWrite): Promise<void> =>
  {
    const response = await fetch(new URL(write.path, target), {
      method: write.method,
      headers: { "content-type": "application/json" },
      ...(write.body.length === 0 ? {} : { body: write.body.toString("utf8") }),
    });
    const body = await response.text();
    if (!write.response.destroyed)
    {
      write.response.writeHead(response.status, { "content-type": "application/json" });
      write.response.end(body);
    }
  };
  const server = createServer((request, response) =>
  {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () =>
    {
      const write: DeferredWrite = {
        method: request.method ?? "GET",
        path: request.url ?? "/",
        body: Buffer.concat(chunks),
        response,
      };
      const providerId = /\/_create\/([^?]+)/u.exec(write.path)?.[1];
      firstProviderId ??= providerId;
      if (rejectionStatus !== undefined && write.path.startsWith("/_bulk"))
      {
        const rejected = bulkRejectionResponse(write.body.toString("utf8"), rejectionStatus);
        count++;
        void rejected.text().then((body) =>
        {
          if (!response.destroyed)
          {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(body);
          }
        });
        return;
      }
      if (
        !released && ((providerId !== undefined && providerId === firstProviderId)
          || (holdBulk && write.path.startsWith("/_bulk")))
      )
      {
        held.push(write);
        count++;
        return;
      }
      void forward(write).catch(() =>
      {
        if (!response.destroyed)
        {
          response.writeHead(503, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: { type: "fixture_forward_failure" } }));
        }
      });
    });
  });
  await new Promise<void>((resolve, reject) =>
  {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Proxy test port is unavailable");
  const release = async (): Promise<void> =>
  {
    released = true;
    rejectionStatus = undefined;
    await Promise.all(held.splice(0).map(forward));
  };
  return {
    node: `http://127.0.0.1:${String(address.port)}`,
    heldCount: () => count,
    rejectBulk: (status) =>
    {
      rejectionStatus = status;
    },
    release,
    stop: async () =>
    {
      await release();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
      {
        server.close((error) => error === undefined ? resolve() : reject(error));
      });
    },
  };
}
