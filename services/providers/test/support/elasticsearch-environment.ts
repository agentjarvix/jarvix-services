/** The suites share the test Elasticsearch; one helper serves the agent, the ingester and the SDK. */
export {
  type ElasticsearchEnvironment,
  isElasticsearchReady,
  startElasticsearchEnvironment,
} from "../../persistence/postgresql/support/elasticsearch-environment.ts";
