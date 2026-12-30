import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  GenericContainer,
  getContainerRuntimeClient,
  ImageName,
  Network,
  type StartedNetwork,
  type StartedTestContainer,
  Wait,
} from "testcontainers";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";

const service = fileURLToPath(new URL("../", import.meta.url));
const image = `jarvix-whatsapp-test:${randomUUID()}`;
const contractsLabel = "com.agentjarvix.whatsapp-gateway.contracts";
const versionLabel = "org.opencontainers.image.version";
const administratorPassword = randomBytes(16).toString("hex");
const runtimePassword = randomBytes(16).toString("hex");
const token = randomBytes(24).toString("hex");
const mediaSecret = randomBytes(24).toString("hex");

const LogLineSchema = z.object({ cliFailure: z.string().optional(), variable: z.string().optional() });

let network: StartedNetwork;
let postgresql: StartedTestContainer;
let redis: StartedTestContainer;

function environment(databaseUser: string, databasePassword: string): Record<string, string>
{
  return {
    GATEWAY_POSTGRES_URL: `postgresql://${databaseUser}:${databasePassword}@postgresql:5432/postgres`,
    GATEWAY_REDIS_URL: "redis://redis:6379",
    GATEWAY_HTTP_TOKEN: token,
    GATEWAY_WORKSPACE_ID: "5b0f2a52-51f8-4c55-9a5e-0d1f2c3b4a59",
    GATEWAY_MEDIA_ENDPOINT: "http://media.invalid:9000",
    GATEWAY_MEDIA_BUCKET: "media",
    GATEWAY_MEDIA_ACCESS_KEY_ID: "media",
    GATEWAY_MEDIA_SECRET_ACCESS_KEY: mediaSecret,
  };
}

/** Runs one command of the image to its end and returns what it wrote. */
async function runToTheEnd(command: string, variables: Record<string, string>): Promise<string>
{
  let output = "";
  const container = await new GenericContainer(image)
    .withNetwork(network)
    .withEnvironment(variables)
    .withCommand([command])
    .withLogConsumer((stream) =>
    {
      stream.on("data", (chunk: Buffer | string) =>
      {
        output += chunk.toString();
      });
    })
    .withWaitStrategy(Wait.forLogMessage(/storage_migration_completed|CONFIG_ENV_MISSING/u))
    .start();
  await container.stop();
  return output;
}

async function labelsOf(reference: string): Promise<Record<string, string>>
{
  const client = await getContainerRuntimeClient();
  const inspected = await client.container.dockerode.getImage(reference).inspect();
  return inspected.Config.Labels;
}

beforeAll(async () =>
{
  network = await new Network().start();
  [postgresql, redis] = await Promise.all([
    new GenericContainer("postgres:18-trixie")
      .withNetwork(network)
      .withNetworkAliases("postgresql")
      .withEnvironment({ POSTGRES_PASSWORD: administratorPassword })
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/u, 2))
      .start(),
    new GenericContainer("redis:8.2.10")
      .withNetwork(network)
      .withNetworkAliases("redis")
      .withCommand(["redis-server", "--appendonly", "yes", "--maxmemory-policy", "noeviction"])
      .withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/u))
      .start(),
    GenericContainer.fromDockerfile(service).build(image, {
      deleteOnExit: true,
    }),
  ]);
});

afterAll(async () =>
{
  await Promise.all([postgresql.stop(), redis.stop()]);
  await network.stop();
});

it("becomes ready with no number paired, on a schema it migrated itself", async () =>
{
  await runToTheEnd("migrate", environment("postgres", administratorPassword));
  const role = await postgresql.exec([
    "psql",
    "-U",
    "postgres",
    "-v",
    "ON_ERROR_STOP=1",
    "-c",
    `CREATE ROLE gateway LOGIN PASSWORD '${runtimePassword}' NOSUPERUSER NOBYPASSRLS NOINHERIT;
     GRANT USAGE ON SCHEMA whatsapp_gateway TO gateway;
     GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA whatsapp_gateway TO gateway;
     GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA whatsapp_gateway TO gateway;`,
  ]);
  expect(role.exitCode, role.output).toBe(0);
  const gateway = await new GenericContainer(image)
    .withNetwork(network)
    .withEnvironment(environment("gateway", runtimePassword))
    .withExposedPorts(8080)
    .withWaitStrategy(Wait.forHttp("/health/live", 8080))
    .start();
  try
  {
    const address = `http://${gateway.getHost()}:${String(gateway.getMappedPort(8080))}/health/ready`;
    await expect.poll(async () => (await fetch(address)).status, { timeout: 30000 }).toBe(200);
  }
  finally
  {
    await gateway.stop();
  }
});

it("stops with the name of a missing variable and prints no value", async () =>
{
  const { GATEWAY_HTTP_TOKEN: _token, ...incomplete } = environment("gateway", runtimePassword);
  const output = await runToTheEnd("serve", incomplete);
  const failure = output.split("\n").filter((line) => line.includes("CONFIG_ENV_MISSING")).map((line) =>
    LogLineSchema.parse(JSON.parse(line))
  );
  expect(failure).toEqual([{ cliFailure: "CONFIG_ENV_MISSING", variable: "GATEWAY_HTTP_TOKEN" }]);
  expect(output).not.toContain(runtimePassword);
  expect(output).not.toContain(mediaSecret);
});

it("names the version of the gateway it was built from", async () =>
{
  const base = /^FROM (\S+)$/mu.exec(readFileSync(`${service}Dockerfile`, "utf8"))?.[1];
  expect(base).toBeDefined();
  const client = await getContainerRuntimeClient();
  await client.image.pull(ImageName.fromString(base ?? ""));
  const labels = await labelsOf(image);
  const gateway = await labelsOf(base ?? "");
  expect(labels[contractsLabel]).toBe(gateway[versionLabel]);
  expect(labels[versionLabel]).toBe(gateway[versionLabel]);
  expect(labels["org.opencontainers.image.base.name"]).toBe(base);
});
