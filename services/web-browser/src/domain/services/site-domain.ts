import { getDomain } from "tldts";

/**
 * The site an address belongs to: the domain that someone registers, by the public list of domain endings, so that
 * `portal.empresa.com.br` and `www.empresa.com.br` are one site and two companies under `com.br` are not. An address with
 * no such domain, such as a number, is a site by itself.
 */
export function siteOf(address: string): string
{
  const host = new URL(address).hostname.toLowerCase();
  return getDomain(host, { allowPrivateDomains: true }) ?? host;
}
