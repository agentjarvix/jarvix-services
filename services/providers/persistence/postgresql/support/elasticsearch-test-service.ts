/** Vitest global setup: the Elasticsearch a test run uses when no cluster is configured. */
import { GenericContainer, Wait } from "testcontainers";

const urlVariable = "PROVIDERS_TEST_ELASTICSEARCH_URL";
const image = "docker.elastic.co/elasticsearch/elasticsearch:9.5.2";

/**
 * Starts one disposable single-node cluster without security for the whole run when the URL is unset; each test
 * file still names its indices under its own prefix. Ryuk removes it if the run dies.
 */
export async function setup(): Promise<(() => Promise<void>) | undefined>
{
  if (process.env[urlVariable]?.trim()) return undefined;
  const container = await new GenericContainer(image)
    .withEnvironment({
      "discovery.type": "single-node",
      "xpack.security.enabled": "false",
      // A disposable cluster on a nearly full CI disk would stop allocating new shards past the disk watermarks.
      "cluster.routing.allocation.disk.threshold_enabled": "false",
      ES_JAVA_OPTS: "-Xms512m -Xmx512m",
    })
    .withExposedPorts(9200)
    .withWaitStrategy(
      Wait.forHttp("/_cluster/health?wait_for_status=yellow&timeout=60s", 9200).forStatusCode(200),
    )
    .withStartupTimeout(180000)
    .start();
  process.env[urlVariable] = `http://${container.getHost()}:${String(container.getMappedPort(9200))}`;
  return async () =>
  {
    Reflect.deleteProperty(process.env, urlVariable);
    await container.stop();
  };
}
