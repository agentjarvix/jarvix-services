/**
 * Preloaded into a child process under test: every `fetch` to a host other than loopback or the test services is
 * refused, so a new outbound host fails the test instead of silently reaching the internet. Each refusal is reported
 * to the parent over IPC.
 */
export interface OfflineFetchRefusal
{
  readonly event: "offline-fetch-refused";
  readonly host: string;
}

const allowedHosts = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

const elasticsearchUrl = process.env["JARVIX_ELASTICSEARCH_URL"];
if (elasticsearchUrl !== undefined) allowedHosts.add(new URL(elasticsearchUrl).hostname);

const allowedFetch = globalThis.fetch;

globalThis.fetch = (input, init) =>
{
  const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
  if (allowedHosts.has(host)) return allowedFetch(input, init);
  const refusal: OfflineFetchRefusal = { event: "offline-fetch-refused", host };
  process.send?.(refusal);
  return Promise.reject(new TypeError(`fetch failed: ${host} is not reachable from this test`));
};
