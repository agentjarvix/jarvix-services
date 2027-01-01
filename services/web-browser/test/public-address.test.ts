import { describe, expect, it } from "vitest";
import { isPublicAddress } from "../src/domain/services/public-address.ts";
import { nonPublicAddresses } from "./non-public-addresses.ts";

describe("isPublicAddress", () =>
{
  it.each([
    "8.8.8.8",
    "1.1.1.1",
    "93.184.216.34",
    "172.15.255.255",
    "172.32.0.1",
    "100.63.255.255",
    "100.128.0.1",
    "2606:4700:4700::1111",
    "2001:4860:4860::8888",
    "::ffff:8.8.8.8",
  ])("takes %s, an address of the open internet", (address) =>
  {
    expect(isPublicAddress(address)).toBe(true);
  });

  it.each([...nonPublicAddresses, "fe80::1%eth0"])(
    "refuses %s, which is not public or hides one that is not",
    (address) =>
    {
      expect(isPublicAddress(address)).toBe(false);
    },
  );

  it.each([
    "",
    "localhost",
    "example.test",
    "1.2.3",
    "1.2.3.4.5",
    "999.1.1.1",
    "0x7f.0.0.1",
    "0x7f.1",
    "0177.0.0.1",
    "127.1",
    "2130706433",
    "::g",
  ])(
    "refuses %j, which is not an address",
    (text) =>
    {
      expect(isPublicAddress(text)).toBe(false);
    },
  );
});
