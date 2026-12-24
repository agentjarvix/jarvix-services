import type { IReceiptStorage } from "../../src/domain/repositories/finance/i-receipt-storage.ts";

interface StoredObject
{
  readonly bytes: Uint8Array;
  readonly contentType: string;
}

/** The receipt storage kept in memory, for a test that needs no object store. */
export class InMemoryReceiptStorage implements IReceiptStorage
{
  readonly objects = new Map<string, StoredObject>();

  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>
  {
    this.objects.set(key, { bytes, contentType });
    return Promise.resolve();
  }

  get(key: string): Promise<Uint8Array | null>
  {
    return Promise.resolve(this.objects.get(key)?.bytes ?? null);
  }

  delete(keys: readonly string[]): Promise<void>
  {
    for (const key of keys) this.objects.delete(key);
    return Promise.resolve();
  }
}
