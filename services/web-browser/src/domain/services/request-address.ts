import { isIP } from "node:net";
import { isPublicAddress } from "./public-address.ts";

/** Name endings that are never a site of the open internet: the machine, a network and a cluster. */
const internalSuffixes: readonly string[] = [
  ".localhost",
  ".local",
  ".localdomain",
  ".internal",
  ".intranet",
  ".lan",
  ".home",
  ".corp",
  ".svc",
  ".cluster.local",
];

/** The host of a URL without the brackets of an IPv6 literal. */
function hostOf(url: URL): string
{
  return url.hostname.replace(/^\[|\]$/gu, "").toLowerCase().replace(/\.$/u, "");
}

/** Whether the host is a name that may be a site of the open internet: it has a dot and does not end as an internal name. */
function isPublicName(host: string): boolean
{
  if (!host.includes(".")) return false;
  return !internalSuffixes.some((suffix) => host === suffix.slice(1) || host.endsWith(suffix));
}

/**
 * The first line of defence for an address a page or a customer gives: web addresses only, no sign-in in the address,
 * and a host that is a public IP literal or a name that may be public. The network rule is what holds when a name points
 * inside, so this only gives a clear answer early and stops the plainest attempts.
 */
export function isOpenableAddress(address: string): boolean
{
  let url: URL;
  try
  {
    url = new URL(address);
  }
  catch
  {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username !== "" || url.password !== "") return false;
  // Only the usual ports of the web, as the network rule lets out.
  if (url.port !== "" && url.port !== "80" && url.port !== "443") return false;
  const host = hostOf(url);
  if (host === "") return false;
  return isIP(host) === 0 ? isPublicName(host) : isPublicAddress(host);
}

/** Schemes a page's own requests may use besides web addresses: inline data and workers, never a file or a script URL. */
const inlineSchemes: ReadonlySet<string> = new Set(["data:", "blob:", "about:"]);

/** Whether a request the page makes while it draws itself may go out. */
export function isAllowedRequest(address: string): boolean
{
  let protocol: string;
  try
  {
    protocol = new URL(address).protocol;
  }
  catch
  {
    return false;
  }
  return inlineSchemes.has(protocol) || isOpenableAddress(address);
}
