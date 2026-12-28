/** Shared test infrastructure beside the database environment: the Elasticsearch the run uses. */
import { randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";

const urlVariable = "PROVIDERS_TEST_ELASTICSEARCH_URL";

function field(value: unknown, name: string): unknown
{
  if (typeof value !== "object" || value === null) return undefined;
  const result: unknown = Reflect.get(value, name);
  return result;
}

/** The names under one field of every entry, or a failure naming what Elasticsearch returned instead. */
function names(entries: unknown, name: string): readonly string[]
{
  if (!Array.isArray(entries)) throw new Error("Elasticsearch returned no list");
  return entries.map((entry) =>
  {
    const value = field(entry, name);
    if (typeof value !== "string") throw new Error(`Elasticsearch entry has no ${name}`);
    return value;
  });
}

export function isElasticsearchReady(response: string): boolean
{
  try
  {
    const health: unknown = JSON.parse(response);
    return field(health, "timed_out") === false && field(health, "number_of_pending_tasks") === 0
      && (field(health, "status") === "yellow" || field(health, "status") === "green");
  }
  catch
  {
    return false;
  }
}

export interface ElasticsearchEnvironment
{
  /** An unauthenticated local endpoint that forwards to the run's Elasticsearch with its credentials. */
  readonly node: string;
  /** The prefix of every index, alias and template this file owns; no other run uses it. */
  readonly indexPrefix: string;
  stop(): Promise<void>;
}

interface ElasticsearchTarget
{
  readonly url: URL;
  readonly authorization: string | undefined;
}

/** The Elasticsearch the run shares: configured, or started by the run's global setup. */
function target(): ElasticsearchTarget
{
  const value = process.env[urlVariable];
  if (value === undefined || value.trim() === "")
  {
    throw new Error(
      `${urlVariable} is required: the test project starts its Elasticsearch in its global setup, or set it to a cluster`,
    );
  }
  const username = process.env["JARVIX_TEST_ELASTICSEARCH_USERNAME"];
  const password = process.env["JARVIX_TEST_ELASTICSEARCH_PASSWORD"];
  if ((username === undefined) !== (password === undefined))
  {
    throw new Error("Elasticsearch test credentials need both a username and a password");
  }
  return {
    url: new URL(value.endsWith("/") ? value : `${value}/`),
    authorization: username === undefined || password === undefined
      ? undefined
      : `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`,
  };
}

/** A listing Elasticsearch answers 404 when nothing matches still carries its empty list. */
async function request(
  elasticsearch: ElasticsearchTarget,
  method: string,
  path: string,
  emptyListing = false,
): Promise<unknown>
{
  const response = await fetch(new URL(path, elasticsearch.url), {
    method,
    headers: elasticsearch.authorization === undefined ? {} : { authorization: elasticsearch.authorization },
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok && !(emptyListing && response.status === 404))
  {
    throw new Error(`Elasticsearch ${method} ${path} failed with ${String(response.status)}`);
  }
  return response.json();
}

/** A file ends with none of its indices or templates; names are listed because wildcard deletes are refused. */
async function removeRunIndices(elasticsearch: ElasticsearchTarget, indexPrefix: string): Promise<void>
{
  const pattern = `${indexPrefix}*`;
  const streams = names(
    field(await request(elasticsearch, "GET", `_data_stream/${pattern}`), "data_streams"),
    "name",
  );
  if (streams.length > 0) await request(elasticsearch, "DELETE", `_data_stream/${streams.join(",")}`);
  const indices = names(
    await request(elasticsearch, "GET", `_cat/indices/${pattern}?format=json&h=index&expand_wildcards=all`),
    "index",
  );
  if (indices.length > 0) await request(elasticsearch, "DELETE", indices.join(","));
  const templates = names(
    field(await request(elasticsearch, "GET", `_index_template/${pattern}`, true), "index_templates"),
    "name",
  );
  if (templates.length > 0) await request(elasticsearch, "DELETE", `_index_template/${templates.join(",")}`);
}

/**
 * The run's Elasticsearch for this test file, behind a local proxy that adds its credentials, so a test passes
 * one endpoint as before. The file names its indices under its own prefix, so runs beside it keep theirs.
 */
export async function startElasticsearchEnvironment(): Promise<ElasticsearchEnvironment>
{
  const elasticsearch = target();
  const indexPrefix = `jxt-${randomBytes(4).toString("hex")}-`;
  const secure = elasticsearch.url.protocol === "https:";
  const forward = secure ? https.request : http.request;
  // A reused keep-alive socket the Docker host closed resets the request in flight ("socket hang up" on a reused
  // socket), which the client sees as "other side closed": every forwarded request gets its own connection.
  const agent = secure ? new https.Agent({ keepAlive: false }) : new http.Agent({ keepAlive: false });
  const server = http.createServer((incoming, outgoing) =>
  {
    const upstream = forward(
      new URL((incoming.url ?? "/").replace(/^\//u, ""), elasticsearch.url),
      {
        method: incoming.method ?? "GET",
        agent,
        headers: {
          ...incoming.headers,
          host: elasticsearch.url.host,
          ...(elasticsearch.authorization === undefined
            ? {}
            : { authorization: elasticsearch.authorization }),
        },
      },
      (reply) =>
      {
        outgoing.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.pipe(outgoing);
      },
    );
    upstream.on("error", (error) => outgoing.destroy(error));
    incoming.pipe(upstream);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Elasticsearch proxy has no TCP port");
  return {
    node: `http://127.0.0.1:${String(address.port)}`,
    indexPrefix,
    stop: async () =>
    {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => error === undefined ? resolve() : reject(error))
      );
      await removeRunIndices(elasticsearch, indexPrefix);
    },
  };
}
