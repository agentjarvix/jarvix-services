import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, expect, it } from "vitest";
import { S3ReceiptStorage } from "../../../src/infrastructure/storage/s3-receipt-storage.ts";

/** The receipt storage against a local S3-compatible server: no real bucket and nothing paid. Ryuk removes the container. */
const user = "finances-test";
const password = "finances-test-secret";
const bucket = "receipts";
let container: StartedTestContainer | undefined;
let storage: S3ReceiptStorage;

beforeAll(async () =>
{
  const started = await new GenericContainer("minio/minio")
    .withEnvironment({ MINIO_ROOT_USER: user, MINIO_ROOT_PASSWORD: password })
    .withCommand(["server", "/data"])
    .withExposedPorts(9000)
    .withWaitStrategy(Wait.forHttp("/minio/health/ready", 9000))
    .start();
  container = started;
  const endpoint = `http://${started.getHost()}:${String(started.getMappedPort(9000))}`;
  const admin = new S3Client({
    endpoint,
    region: "auto",
    credentials: { accessKeyId: user, secretAccessKey: password },
    forcePathStyle: true,
  });
  await admin.send(new CreateBucketCommand({ Bucket: bucket }));
  admin.destroy();
  storage = new S3ReceiptStorage({ endpoint, bucket, accessKeyId: user, secretAccessKey: password });
}, 120000);

afterAll(async () =>
{
  // Nothing to stop when the server never started.
  await container?.stop();
});

it("keeps a file under its key, returns its bytes, and deletes it; a key with no object is not an error", async () =>
{
  await storage.put("app/t/tx/1", new Uint8Array([1, 2, 3]), "image/jpeg");
  await storage.put("app/t/tx/2", new Uint8Array([4]), "image/jpeg");
  expect([...await storage.get("app/t/tx/1") ?? []]).toEqual([1, 2, 3]);
  expect(await storage.get("app/t/tx/missing")).toBeNull();
  await storage.delete(["app/t/tx/1", "app/t/tx/missing"]);
  expect(await storage.get("app/t/tx/1")).toBeNull();
  expect([...await storage.get("app/t/tx/2") ?? []]).toEqual([4]);
  await storage.delete([]);
});
