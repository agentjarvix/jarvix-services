export interface StoredObject
{
  readonly bytes: Uint8Array;
  readonly contentType: string;
}

export interface StoredObjectSize
{
  readonly key: string;
  readonly bytes: number;
}

/** Where the files are kept, outside the database. Only this service reads and writes them. */
export interface IObjectStorage
{
  put(key: string, object: StoredObject): Promise<void>;
  /** Null when there is none. */
  get(key: string): Promise<StoredObject | null>;
  /** The type that it was put with, without reading its bytes; null when there is none. */
  contentType(key: string): Promise<string | null>;
  /** Everything whose key begins with the prefix. */
  list(prefix: string): Promise<readonly StoredObjectSize[]>;
  /** Deletes the objects; a key with no object is not an error. */
  delete(keys: readonly string[]): Promise<void>;
}
