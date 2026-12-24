/** Where the bytes of the receipts are kept, outside the database. Only this service reads and writes them. */
export interface IReceiptStorage
{
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  /** The bytes under the key, or null when there are none. */
  get(key: string): Promise<Uint8Array | null>;
  /** Deletes the objects; a key with no object is not an error. */
  delete(keys: readonly string[]): Promise<void>;
}
