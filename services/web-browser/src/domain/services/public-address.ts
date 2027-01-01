import ipaddr from "ipaddr.js";
import { isIP } from "node:net";

/**
 * True only for an address of the open internet: the one rule of the service, for the browser and for a page read
 * without it. Anything private, loopback, link-local, shared (CGNAT), cluster, metadata (169.254.169.254), multicast,
 * reserved or documentation is refused, in IPv4 or IPv6, and so are the IPv6 forms that carry an IPv4 address (NAT64,
 * 6to4, Teredo), except the mapped one, which is judged by the address inside. Text that is not an address is refused.
 */
export function isPublicAddress(address: string): boolean
{
  // The library also reads forms such as 0x7f.1, which are not written as an address.
  if (isIP(address) === 0 || !ipaddr.isValid(address)) return false;
  const ip = ipaddr.process(address);
  if (ip.range() !== "unicast") return false;
  // Global unicast is 2000::/3; anything outside it is not for the open internet.
  return ip.kind() !== "ipv6" || ip.match(ipaddr.parseCIDR("2000::/3"));
}
