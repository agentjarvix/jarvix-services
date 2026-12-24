/** The suites share the devbox Elasticsearch; one helper serves the agent, the ingester and the SDK. */
export {
  type ElasticsearchEnvironment,
  isElasticsearchReady,
  startElasticsearchEnvironment,
} from "../../persistence/postgresql/support/elasticsearch-environment.ts";
