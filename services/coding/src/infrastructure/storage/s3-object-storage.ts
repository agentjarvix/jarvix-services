import {
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type {
  IObjectStorage,
  StoredObject,
  StoredObjectSize,
} from "../../domain/repositories/work/i-object-storage.ts";

/** Where the storage is: an S3-compatible service, such as Cloudflare R2, with a bucket that only this service uses. */
export interface ObjectStorageSettings
{
  readonly endpoint: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

/** The most keys one delete request takes. */
const deleteBatch = 1000;

function isMissing(error: unknown): boolean
{
  return error instanceof Error && (error.name === "NoSuchKey" || error.name === "NotFound");
}

export class S3ObjectStorage implements IObjectStorage
{
  private readonly client: S3Client;

  public constructor(private readonly settings: ObjectStorageSettings)
  {
    this.client = new S3Client({
      endpoint: settings.endpoint,
      region: "auto",
      credentials: { accessKeyId: settings.accessKeyId, secretAccessKey: settings.secretAccessKey },
      forcePathStyle: true,
      requestChecksumCalculation: "WHEN_REQUIRED",
    });
  }

  public async put(key: string, { bytes, contentType }: StoredObject): Promise<void>
  {
    await this.client.send(
      new PutObjectCommand({ Bucket: this.settings.bucket, Key: key, Body: bytes, ContentType: contentType }),
    );
  }

  public async get(key: string): Promise<StoredObject | null>
  {
    try
    {
      const found = await this.client.send(new GetObjectCommand({ Bucket: this.settings.bucket, Key: key }));
      if (found.Body === undefined) return null;
      return {
        bytes: await found.Body.transformToByteArray(),
        contentType: found.ContentType ?? "application/octet-stream",
      };
    }
    catch (error)
    {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  public async contentType(key: string): Promise<string | null>
  {
    try
    {
      const found = await this.client.send(new HeadObjectCommand({ Bucket: this.settings.bucket, Key: key }));
      return found.ContentType ?? "application/octet-stream";
    }
    catch (error)
    {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  public async list(prefix: string): Promise<readonly StoredObjectSize[]>
  {
    const objects: StoredObjectSize[] = [];
    let next: string | undefined;
    do
    {
      const page = await this.client.send(
        new ListObjectsV2Command({ Bucket: this.settings.bucket, Prefix: prefix, ContinuationToken: next }),
      );
      for (const { Key, Size } of page.Contents ?? [])
      {
        if (Key !== undefined) objects.push({ key: Key, bytes: Size ?? 0 });
      }
      next = page.NextContinuationToken;
    }
    while (next !== undefined);
    return objects;
  }

  public async delete(keys: readonly string[]): Promise<void>
  {
    for (let start = 0; start < keys.length; start += deleteBatch)
    {
      const deleted = await this.client.send(
        new DeleteObjectsCommand({
          Bucket: this.settings.bucket,
          Delete: { Objects: keys.slice(start, start + deleteBatch).map((Key) => ({ Key })), Quiet: true },
        }),
      );
      // The request itself succeeds when only some of them could not be deleted.
      const failed = deleted.Errors?.length ?? 0;
      if (failed > 0) throw new Error(`${String(failed)} objects could not be deleted`);
    }
  }
}
