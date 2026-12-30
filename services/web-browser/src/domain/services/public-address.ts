import { isIP } from "node:net";

/** One IPv4 range, as its first address and its prefix length. */
interface Ipv4Range
{
  readonly base: number;
  readonly bits: number;
}

function ipv4Number(address: string): number
{
  const parts = address.split(".").map(Number);
  return ((parts[0] ?? 0) * 16_777_216) + ((parts[1] ?? 0) * 65_536) + ((parts[2] ?? 0) * 256)
    + (parts[3] ?? 0);
}

function range(address: string, bits: number): Ipv4Range
{
  return { base: ipv4Number(address), bits };
}

/** What an address of the open internet is never: this host, private, shared, link-local, test, benchmark, multicast, reserved. */
const nonPublicIpv4: readonly Ipv4Range[] = [
  range("0.0.0.0", 8),
  range("10.0.0.0", 8),
  range("100.64.0.0", 10),
  range("127.0.0.0", 8),
  range("169.254.0.0", 16),
  range("172.16.0.0", 12),
  range("192.0.0.0", 24),
  range("192.0.2.0", 24),
  range("192.88.99.0", 24),
  range("192.168.0.0", 16),
  range("198.18.0.0", 15),
  range("198.51.100.0", 24),
  range("203.0.113.0", 24),
  range("224.0.0.0", 3),
];

function ipv4IsPublic(address: string): boolean
{
  const value = ipv4Number(address);
  return !nonPublicIpv4.some(({ base, bits }) =>
  {
    const size = 2 ** (32 - bits);
    return value >= base && value < base + size;
  });
}

/** The eight 16-bit groups of an IPv6 address, written out in full; null when it is not one. */
function ipv6Groups(address: string): readonly number[] | null
{
  let text = address.toLowerCase();
  const zone = text.indexOf("%");
  if (zone >= 0) text = text.slice(0, zone);
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  if (tail.includes("."))
  {
    if (isIP(tail) !== 4) return null;
    const value = ipv4Number(tail);
    text = `${text.slice(0, lastColon + 1)}${Math.floor(value / 65_536).toString(16)}:${
      (value % 65_536).toString(16)
    }`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = (halves[0] ?? "") === "" ? [] : (halves[0] ?? "").split(":");
  const rest = halves.length === 2 ? ((halves[1] ?? "") === "" ? [] : (halves[1] ?? "").split(":")) : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return null;
  const groups = [...head, ...Array.from({ length: halves.length === 2 ? missing : 0 }, () => "0"), ...rest]
    .map((group) => Number.parseInt(group, 16));
  return groups.length === 8
      && groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff)
    ? groups
    : null;
}

function embeddedIpv4(high: number, low: number): string
{
  return `${String(Math.floor(high / 256))}.${String(high % 256)}.${String(Math.floor(low / 256))}.${
    String(low % 256)
  }`;
}

function ipv6IsPublic(address: string): boolean
{
  const groups = ipv6Groups(address);
  if (groups === null) return false;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  const first = g0 ?? 0;
  const high = g6 ?? 0;
  const low = g7 ?? 0;
  const zeroPrefix = groups.slice(0, 5).every((group) => group === 0);
  // The unspecified address, the loopback and the IPv4-compatible form (::a.b.c.d) are never public.
  if (zeroPrefix && g5 === 0) return false;
  // IPv4-mapped (::ffff:a.b.c.d): public only when the IPv4 address inside is.
  if (zeroPrefix && g5 === 0xffff) return ipv4IsPublic(embeddedIpv4(high, low));
  // NAT64 (64:ff9b::/96) carries an IPv4 address in its last 32 bits.
  if (first === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0)
  {
    return ipv4IsPublic(embeddedIpv4(high, low));
  }
  // 6to4 (2002::/16) carries the IPv4 address in the next 32 bits.
  if (first === 0x2002) return ipv4IsPublic(embeddedIpv4(g1 ?? 0, g2 ?? 0));
  if ((first & 0xfe00) === 0xfc00) return false; // unique local fc00::/7
  if ((first & 0xffc0) === 0xfe80) return false; // link-local fe80::/10
  if ((first & 0xffc0) === 0xfec0) return false; // site-local fec0::/10, deprecated
  if ((first & 0xff00) === 0xff00) return false; // multicast
  if (first === 0x2001 && g1 === 0x0db8) return false; // documentation
  if (first === 0x2001 && g1 === 0) return false; // Teredo and the 2001::/23 protocol assignments
  if (first === 0x100 && g1 === 0 && g2 === 0 && g3 === 0) return false; // discard-only
  // Global unicast is 2000::/3; anything outside it is not for the open internet.
  return (first & 0xe000) === 0x2000;
}

/**
 * True only for an address of the open internet. Anything private, loopback, link-local, shared (CGNAT), cluster,
 * metadata (169.254.169.254), multicast, reserved or documentation, in IPv4 or IPv6, and the IPv4 addresses hidden
 * inside IPv6 forms, is refused. Text that is not an address is refused.
 */
export function isPublicAddress(address: string): boolean
{
  const family = isIP(address);
  if (family === 4) return ipv4IsPublic(address);
  if (family === 6) return ipv6IsPublic(address);
  return false;
}
