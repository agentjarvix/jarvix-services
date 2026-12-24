import { createHash } from "node:crypto";

/** A bounded, order-independent digest: pagination limits do not change a completion proof. */
export class ProviderResultDigest
{
  private sum = 0n;
  private count = 0n;
  add(recordId: string, contentHash: string): void
  {
    const value = createHash("sha256").update(JSON.stringify([recordId, contentHash])).digest("hex");
    this.sum = (this.sum + BigInt(`0x${value}`)) % (1n << 256n);
    this.count++;
  }
  value(): string
  {
    return createHash("sha256").update(JSON.stringify([this.count.toString(), this.sum.toString(16)])).digest(
      "hex",
    );
  }
}
