import type { LookupAddress } from "node:dns";
import { lookup as systemLookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isPublicAddress } from "../../domain/services/public-address.ts";

/** Who is reading: the name of the service and where to learn about it, and no disguise as a browser. */
export const fetcherUserAgent = "JarvixKnowledgeBase/1.0 (+https://agentjarvix.com)";

/** Why a fetch was refused or failed; the Console shows the customer a plain reason for each. */
export type FetchFailure =
  | "SCHEME"
  | "CREDENTIALS"
  | "PORT"
  | "ADDRESS"
  | "DNS"
  | "REDIRECTS"
  | "TOO_LARGE"
  | "TIMEOUT"
  | "HTTP_STATUS"
  | "NETWORK";

export class FetchRefusedError extends Error
{
  public constructor(
    public readonly failure: FetchFailure,
    message: string,
    /** For HTTP_STATUS: the status the site answered. */
    public readonly httpStatus?: number,
  )
  {
    super(message);
    this.name = "FetchRefusedError";
  }
}

/** A name resolved to every address it has, as the fetcher needs to judge all of them. */
export type AddressResolver = (hostname: string) => Promise<readonly LookupAddress[]>;

export interface PublicFetchLimits
{
  /** The most bytes read from a body; a longer one is refused. */
  readonly maxBytes: number;
  /** The whole fetch, redirects included. */
  readonly timeoutMs: number;
  readonly maxRedirects: number;
}

export const pageLimits: PublicFetchLimits = {
  maxBytes: 5 * 1024 * 1024,
  timeoutMs: 30_000,
  maxRedirects: 5,
};

/** What a caller may say about what it already has, so the site can answer "not modified". */
export interface ConditionalRequest
{
  readonly etag?: string | null;
  readonly lastModified?: string | null;
}

/** The parts a test replaces; production uses the system's resolver and the real address rule. */
export interface PublicFetchDependencies
{
  readonly resolve: AddressResolver;
  readonly isPublic: (address: string) => boolean;
  /** The ports a customer's address may name, as text; the empty one is the scheme's own. */
  readonly allowedPorts: ReadonlySet<string>;
}

export const systemDependencies: PublicFetchDependencies = {
  resolve: (hostname) => systemLookup(hostname, { all: true }),
  isPublic: isPublicAddress,
  allowedPorts: new Set(["", "80", "443"]),
};

export interface FetchedBody
{
  readonly status: "OK";
  readonly finalUrl: string;
  readonly contentType: string | null;
  readonly body: Buffer;
  readonly etag: string | null;
  readonly lastModified: string | null;
}

export interface FetchNotModified
{
  readonly status: "NOT_MODIFIED";
  readonly finalUrl: string;
}

export type PublicFetchResult = FetchedBody | FetchNotModified;

const redirectStatuses: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** Resolve the name, and refuse it when any address it has is not public. Returns the one address to connect to. */
async function checkedAddress(url: URL, dependencies: PublicFetchDependencies): Promise<LookupAddress>
{
  const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
  // A literal address is judged as it is; a name is resolved once, here, and the connection goes to what was judged.
  const addresses = await dependencies.resolve(host).catch((cause: unknown) =>
  {
    throw new FetchRefusedError("DNS", `The name ${host} did not resolve: ${String(cause)}`);
  });
  const first = addresses[0];
  if (first === undefined) throw new FetchRefusedError("DNS", `The name ${host} has no address`);
  const refused = addresses.find((entry) => !dependencies.isPublic(entry.address));
  if (refused !== undefined)
  {
    throw new FetchRefusedError("ADDRESS", `The name ${host} has an address that is not public`);
  }
  return first;
}

function headerValue(value: string | readonly string[] | undefined): string | null
{
  if (typeof value === "string") return value;
  if (value === undefined) return null;
  return value[0] ?? null;
}

interface RawResponse
{
  readonly status: number;
  readonly location: string | null;
  readonly contentType: string | null;
  readonly etag: string | null;
  readonly lastModified: string | null;
  readonly body: Buffer;
}

function once(
  url: URL,
  address: LookupAddress,
  headers: Record<string, string>,
  limits: PublicFetchLimits,
  signal: AbortSignal,
): Promise<RawResponse>
{
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise<RawResponse>((resolve, reject) =>
  {
    const outgoing = send(url, {
      method: "GET",
      headers,
      signal,
      // The connection goes to the address that was judged, never to a second answer of the name.
      lookup: (_hostname, options, callback) =>
      {
        if (typeof options === "object" && options.all === true) callback(null, [address]);
        else callback(null, address.address, address.family);
      },
      servername: url.protocol === "https:" && !/^[\d.]+$|:/u.test(url.hostname) ? url.hostname : undefined,
    }, (response) =>
    {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) =>
      {
        size += chunk.length;
        if (size > limits.maxBytes)
        {
          response.destroy();
          reject(
            new FetchRefusedError("TOO_LARGE", `The body is larger than ${String(limits.maxBytes)} bytes`),
          );
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () =>
      {
        resolve({
          status: response.statusCode ?? 0,
          location: headerValue(response.headers.location),
          contentType: headerValue(response.headers["content-type"]),
          etag: headerValue(response.headers.etag),
          lastModified: headerValue(response.headers["last-modified"]),
          body: Buffer.concat(chunks),
        });
      });
      response.on("error", (cause: Error) =>
      {
        reject(
          signal.aborted
            ? new FetchRefusedError("TIMEOUT", "The fetch took too long")
            : new FetchRefusedError("NETWORK", `The site could not be reached: ${cause.message}`),
        );
      });
    });
    outgoing.on("error", (cause: Error) =>
    {
      reject(
        signal.aborted
          ? new FetchRefusedError("TIMEOUT", "The fetch took too long")
          : new FetchRefusedError("NETWORK", `The site could not be reached: ${cause.message}`),
      );
    });
    outgoing.end();
  });
}

/**
 * Fetch an address the customer gave, and nothing else: only http and https on the usual ports, no credentials in the
 * address, the name resolved first and every address it has judged, the connection pinned to the address that was
 * judged, every redirect judged the same way, and the size and the time capped. A site that has not changed answers
 * NOT_MODIFIED when the caller says what it holds.
 */
export async function fetchPublic(
  address: string,
  limits: PublicFetchLimits,
  conditional: ConditionalRequest = {},
  dependencies: PublicFetchDependencies = systemDependencies,
): Promise<PublicFetchResult>
{
  const signal = AbortSignal.timeout(limits.timeoutMs);
  let current: URL;
  let original: URL;
  try
  {
    current = new URL(address);
    original = new URL(address);
  }
  catch
  {
    throw new FetchRefusedError("SCHEME", "The address is not a web address");
  }
  for (let hop = 0; hop <= limits.maxRedirects; hop += 1)
  {
    if (current.protocol !== "http:" && current.protocol !== "https:")
    {
      throw new FetchRefusedError("SCHEME", "Only http and https addresses are read");
    }
    if (current.username !== "" || current.password !== "")
    {
      throw new FetchRefusedError("CREDENTIALS", "An address with a user or a password is not read");
    }
    if (!dependencies.allowedPorts.has(current.port))
    {
      throw new FetchRefusedError("PORT", "Only the ports 80 and 443 are read");
    }
    const resolved = await checkedAddress(current, dependencies);
    const headers: Record<string, string> = {
      accept: "text/html,application/xhtml+xml,application/pdf,text/plain;q=0.8,*/*;q=0.5",
      "user-agent": fetcherUserAgent,
      "accept-encoding": "identity",
    };
    // What the caller holds is the state of the address it gave: another host knows nothing of it, and a redirect to one
    // must not be told what the first one served.
    if (current.host === original.host)
    {
      if (conditional.etag) headers["if-none-match"] = conditional.etag;
      if (conditional.lastModified) headers["if-modified-since"] = conditional.lastModified;
    }
    const response = await once(current, resolved, headers, limits, signal);
    if (response.status === 304) return { status: "NOT_MODIFIED", finalUrl: current.toString() };
    if (redirectStatuses.has(response.status))
    {
      if (response.location === null)
      {
        throw new FetchRefusedError("HTTP_STATUS", "A redirect with no place to go");
      }
      try
      {
        current = new URL(response.location, current);
      }
      catch
      {
        throw new FetchRefusedError("SCHEME", "A redirect to something that is not an address");
      }
      continue;
    }
    if (response.status < 200 || response.status >= 300)
    {
      throw new FetchRefusedError(
        "HTTP_STATUS",
        `The site answered ${String(response.status)}`,
        response.status,
      );
    }
    return {
      status: "OK",
      finalUrl: current.toString(),
      contentType: response.contentType,
      body: response.body,
      etag: response.etag,
      lastModified: response.lastModified,
    };
  }
  throw new FetchRefusedError("REDIRECTS", `More than ${String(limits.maxRedirects)} redirects`);
}
