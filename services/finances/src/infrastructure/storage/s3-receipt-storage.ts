import { DeleteObjectsCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { IReceiptStorage } from "../../domain/repositories/finance/i-receipt-storage.ts";

/** Where the receipt storage is: an S3-compatible service, such as Cloudflare R2, that only this service uses. */
export interface ReceiptStorageSettings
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

export class S3ReceiptStorage implements IReceiptStorage
{
  private readonly client: S3Client;

  constructor(private readonly settings: ReceiptStorageSettings)
  {
    this.client = new S3Client({
      endpoint: settings.endpoint,
      region: "auto",
      credentials: { accessKeyId: settings.accessKeyId, secretAccessKey: settings.secretAccessKey },
      forcePathStyle: true,
      requestChecksumCalculation: "WHEN_REQUIRED",
    });
  }

  async put(key: string, bytes: Uint8Array, contentType: string): Promise<void>
  {
    await this.client.send(
      new PutObjectCommand({ Bucket: this.settings.bucket, Key: key, Body: bytes, ContentType: contentType }),
    );
  }

  async get(key: string): Promise<Uint8Array | null>
  {
    try
    {
      const found = await this.client.send(new GetObjectCommand({ Bucket: this.settings.bucket, Key: key }));
      return found.Body === undefined ? null : await found.Body.transformToByteArray();
    }
    catch (error)
    {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async delete(keys: readonly string[]): Promise<void>
  {
    for (let start = 0; start < keys.length; start += deleteBatch)
    {
      await this.client.send(
        new DeleteObjectsCommand({
          Bucket: this.settings.bucket,
          Delete: { Objects: keys.slice(start, start + deleteBatch).map((Key) => ({ Key })), Quiet: true },
        }),
      );
    }
  }
}
