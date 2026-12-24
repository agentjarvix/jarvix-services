/** Vitest global setup: the PostgreSQL with PostGIS a test run uses when no server is configured. */
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { GenericContainer, Wait } from "testcontainers";

const urlVariable = "CITIES_TEST_POSTGRES_URL";
/** The official image plus PostGIS, built once from this directory's Dockerfile; the official image has none. */
const imageTag = "cities-test-postgres:pg18-postgis-3.7.0";
const dockerfile = "Dockerfile.postgis";
const sharedMemoryBytes = 256 * 1024 * 1024;

/**
 * Starts one disposable server for the whole run when the URL is unset and hands its administrator URL to the test
 * files, which keep their own database copied from the migrated template. Ryuk removes it if the run dies.
 */
export async function setup(): Promise<(() => Promise<void>) | undefined>
{
  if (process.env[urlVariable]?.trim()) return undefined;
  const image = await GenericContainer.fromDockerfile(dirname(fileURLToPath(import.meta.url)), dockerfile)
    .build(imageTag, { deleteOnExit: false });
  const container = await image
    .withEnvironment({ POSTGRES_PASSWORD: "postgres" })
    .withSharedMemorySize(sharedMemoryBytes)
    // Parallel test files each hold their own pools; the image default of 100 connections runs out.
    .withCommand(["postgres", "-c", "max_connections=500"])
    .withExposedPorts(5432)
    // The image restarts PostgreSQL once after running its init scripts.
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/u, 2))
    .start();
  process.env[urlVariable] = `postgres://postgres:postgres@${container.getHost()}:${
    String(container.getMappedPort(5432))
  }/postgres`;
  return async () =>
  {
    Reflect.deleteProperty(process.env, urlVariable);
    await container.stop();
  };
}
