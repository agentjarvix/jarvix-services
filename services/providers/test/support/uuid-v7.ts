import { randomBytes } from "node:crypto";

/** A version 7 UUID, as the regions of cities-of-world carry: tests need ids the contract accepts. */
export function uuidV7(): string
{
  const timestamp = Date.now().toString(16).padStart(12, "0");
  const random = randomBytes(10).toString("hex");
  const variant = (parseInt(random.slice(4, 6), 16) & 0x3f | 0x80).toString(16);
  return `${timestamp.slice(0, 8)}-${timestamp.slice(8)}-7${random.slice(0, 3)}-${variant}${
    random.slice(6, 8)
  }-${random.slice(8, 20)}`;
}
