import ipaddr from "ipaddr.js";
import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import type { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { type DefaultTreeAdapterMap, parse } from "parse5";
import type { TavilySearchResult } from "../tavily/tavily-search.ts";

export type PageFailure =
  | "BLOCKED"
  | "NETWORK_ERROR"
  | "TIMEOUT"
  | "UNSUPPORTED"
  | "TOO_LARGE"
  | "REDIRECT_LIMIT"
  | "HTTP_ERROR";
export interface PageReadResult
{
  readonly text: string;
  readonly failure: PageFailure | null;
}
export interface PageLimits
{
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly maxRedirects: number;
}

export function publicAddress(address: string): boolean
{
  if (!ipaddr.isValid(address)) return false;
  const ip = ipaddr.process(address);
  if (ip.range() !== "unicast") return false;
  if (ip.kind() === "ipv6") return ip.match(ipaddr.parseCIDR("2000::/3"));
  return true;
}

export function readableHtml(html: string): string
{
  const root = parse(html);
  const pending: DefaultTreeAdapterMap["node"][] = [root];
  const text: string[] = [];
  while (pending.length > 0)
  {
    const node = pending.pop();
    if (node === undefined) break;
    if (
      "tagName" in node && ["script", "style", "noscript", "template", "svg", "head"].includes(node.tagName)
    ) continue;
    if ("value" in node) text.push(node.value);
    if ("childNodes" in node) pending.push(...[...node.childNodes].reverse());
  }
  return text.join(" ").replace(/\s+/gu, " ").trim();
}

class PageError extends Error
{
  constructor(readonly reason: PageFailure)
  {
    super(reason);
  }
}

async function requestPage(url: URL, signal: AbortSignal): Promise<http.IncomingMessage>
{
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username !== "" || url.password !== "")
  {
    throw new PageError("BLOCKED");
  }
  const hostname = url.hostname.replace(/^\[|\]$/gu, "");
  const addresses = ipaddr.isValid(hostname)
    ? [{ address: hostname }]
    : await lookup(hostname, { all: true });
  if (signal.aborted) throw new PageError("TIMEOUT");
  if (addresses.length === 0 || addresses.some(({ address }) => !publicAddress(address)))
  {
    throw new PageError("BLOCKED");
  }
  const address = addresses[0]?.address;
  if (address === undefined) throw new PageError("BLOCKED");
  return new Promise((resolve, reject) =>
  {
    const transport = url.protocol === "https:" ? https : http;
    const request = transport.request({
      hostname: address,
      port: url.port || (url.protocol === "https:" ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: "GET",
      headers: { host: url.host, accept: "text/html,text/plain", "accept-encoding": "gzip, deflate, br" },
      servername: hostname,
      signal,
      agent: false,
    }, resolve);
    request.on("error", reject);
    request.end();
  });
}

async function decodeBody(
  response: http.IncomingMessage,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string>
{
  const encoding = response.headers["content-encoding"]?.toLowerCase() ?? "identity";
  let stream: Readable = response;
  if (encoding === "gzip") stream = response.pipe(createGunzip());
  else if (encoding === "deflate") stream = response.pipe(createInflate());
  else if (encoding === "br") stream = response.pipe(createBrotliDecompress());
  else if (encoding !== "identity")
  {
    response.destroy();
    throw new PageError("UNSUPPORTED");
  }
  if (stream !== response) response.on("error", (error) => stream.destroy(error));
  const abort = (): void =>
  {
    response.destroy();
    stream.destroy();
  };
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  const chunks: Buffer[] = [];
  let size = 0;
  try
  {
    for await (const chunk of stream)
    {
      if (!Buffer.isBuffer(chunk)) throw new PageError("UNSUPPORTED");
      size += chunk.length;
      if (size > maxBytes) throw new PageError("TOO_LARGE");
      chunks.push(chunk);
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  }
  finally
  {
    signal.removeEventListener("abort", abort);
    stream.destroy();
    response.destroy();
  }
}

/** All content is transient; failures preserve the selected result excerpt. */
export async function readPublicPage(result: TavilySearchResult, limits: PageLimits): Promise<PageReadResult>
{
  if (
    !Number.isSafeInteger(limits.timeoutMs) || limits.timeoutMs < 1 || limits.timeoutMs > 2147483647
    || !Number.isSafeInteger(limits.maxBytes) || limits.maxBytes < 1
    || !Number.isSafeInteger(limits.maxRedirects) || limits.maxRedirects < 0
  ) throw new RangeError("Invalid public page limits");
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) =>
  {
    timer = setTimeout(() =>
    {
      controller.abort();
      reject(new PageError("TIMEOUT"));
    }, limits.timeoutMs);
  });
  const operation = async (): Promise<PageReadResult> =>
  {
    let url = new URL(result.url);
    for (let redirects = 0;; redirects++)
    {
      const response = await requestPage(url, controller.signal);
      const status = response.statusCode ?? 0;
      if ([301, 302, 303, 307, 308].includes(status))
      {
        response.destroy();
        if (redirects >= limits.maxRedirects) throw new PageError("REDIRECT_LIMIT");
        if (response.headers.location === undefined) throw new PageError("UNSUPPORTED");
        url = new URL(response.headers.location, url);
        continue;
      }
      if (status < 200 || status >= 300)
      {
        response.destroy();
        throw new PageError("HTTP_ERROR");
      }
      const contentType = response.headers["content-type"]?.toLowerCase() ?? "";
      if (
        !/^text\/(html|plain)(?:\s*;|\s*$)/u.test(contentType)
        || (/charset=/u.test(contentType)
          && !/charset=["']?(utf-8|utf8)["']?(?:\s*;|\s*$)/u.test(contentType))
      )
      {
        response.destroy();
        throw new PageError("UNSUPPORTED");
      }
      const body = await decodeBody(response, limits.maxBytes, controller.signal);
      return { text: contentType.startsWith("text/html") ? readableHtml(body) : body, failure: null };
    }
  };
  try
  {
    return await Promise.race([operation(), timeout]);
  }
  catch (error)
  {
    return {
      text: result.content,
      failure: controller.signal.aborted
        ? "TIMEOUT"
        : error instanceof PageError
        ? error.reason
        : "NETWORK_ERROR",
    };
  }
  finally
  {
    if (timer !== undefined) clearTimeout(timer);
  }
}
