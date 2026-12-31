import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/** Starts its service once per run, unless its URL already points at a running one. */
const citiesPostgresql = fileURLToPath(
  new URL(
    "../../services/cities-of-world/persistence/postgresql/support/postgresql-test-service.ts",
    import.meta.url,
  ),
);

const providersPostgresql = fileURLToPath(
  new URL(
    "../../services/providers/persistence/postgresql/support/postgresql-test-service.ts",
    import.meta.url,
  ),
);
const providersElasticsearch = fileURLToPath(
  new URL(
    "../../services/providers/persistence/postgresql/support/elasticsearch-test-service.ts",
    import.meta.url,
  ),
);

const remindersPostgresql = fileURLToPath(
  new URL(
    "../../services/reminders/persistence/postgresql/support/postgresql-test-service.ts",
    import.meta.url,
  ),
);

const knowledgePostgresql = fileURLToPath(
  new URL(
    "../../services/knowledge-base/persistence/postgresql/support/postgresql-test-service.ts",
    import.meta.url,
  ),
);

const codingPostgresql = fileURLToPath(
  new URL(
    "../../services/coding/persistence/postgresql/support/postgresql-test-service.ts",
    import.meta.url,
  ),
);

const webBrowserPostgresql = fileURLToPath(
  new URL(
    "../../services/web-browser/persistence/postgresql/support/postgresql-test-service.ts",
    import.meta.url,
  ),
);

const financesPostgresql = fileURLToPath(
  new URL(
    "../../services/finances/persistence/postgresql/support/postgresql-test-service.ts",
    import.meta.url,
  ),
);

export default defineConfig({
  root: fileURLToPath(new URL("../../", import.meta.url)),
  test: {
    projects: [
      {
        test: {
          name: "cities-of-world",
          globalSetup: [citiesPostgresql],
          // Files share the run's PostgreSQL, each file with its own database.
          fileParallelism: false,
          root: "services/cities-of-world",
          include: ["test/**/*.test.ts", "persistence/postgresql/test/**/*.test.ts"],
          environment: "node",
          hookTimeout: 300000,
          testTimeout: 60000,
        },
      },
      {
        test: {
          name: "providers",
          globalSetup: [providersPostgresql, providersElasticsearch],
          // Files share the run's PostgreSQL and Elasticsearch, each file with its own database and indices.
          fileParallelism: false,
          root: "services/providers",
          include: ["test/**/*.test.ts", "persistence/postgresql/test/**/*.test.ts"],
          environment: "node",
          hookTimeout: 300000,
          testTimeout: 60000,
        },
      },
      {
        test: {
          name: "reminders",
          globalSetup: [remindersPostgresql],
          // Files share the run's PostgreSQL, each file with its own database.
          fileParallelism: false,
          root: "services/reminders",
          include: ["persistence/postgresql/test/**/*.test.ts"],
          environment: "node",
          hookTimeout: 300000,
          testTimeout: 60000,
        },
      },
      {
        test: {
          // What needs no database: the door, the tools and the notices run against an in-memory repository.
          name: "reminders-unit",
          root: "services/reminders",
          include: ["test/**/*.test.ts"],
          environment: "node",
          testTimeout: 60000,
        },
      },
      {
        test: {
          // What needs no database: the address rules and the fetcher against a local server.
          name: "knowledge-base-unit",
          root: "services/knowledge-base",
          include: ["test/**/*.test.ts"],
          environment: "node",
          testTimeout: 60000,
        },
      },
      {
        test: {
          // What needs no browser and no database: the line, the address rules, the opening of a page and the MCP door, against a fake engine.
          name: "web-browser-unit",
          root: "services/web-browser",
          include: ["test/**/*.test.ts"],
          exclude: ["test/chromium/**"],
          environment: "node",
          testTimeout: 60000,
        },
      },
      {
        test: {
          name: "web-browser",
          globalSetup: [webBrowserPostgresql],
          // Files share the run's PostgreSQL, each file with its own database.
          fileParallelism: false,
          root: "services/web-browser",
          include: ["persistence/postgresql/test/**/*.test.ts"],
          environment: "node",
          hookTimeout: 300000,
          testTimeout: 60000,
        },
      },
      {
        test: {
          name: "knowledge-base",
          globalSetup: [knowledgePostgresql],
          // Files share the run's PostgreSQL, each file with its own database.
          fileParallelism: false,
          root: "services/knowledge-base",
          include: ["persistence/postgresql/test/**/*.test.ts"],
          environment: "node",
          hookTimeout: 300000,
          testTimeout: 60000,
        },
      },
      {
        test: {
          name: "coding",
          globalSetup: [codingPostgresql],
          // Files share the run's PostgreSQL, each file with its own database.
          fileParallelism: false,
          root: "services/coding",
          include: ["persistence/postgresql/test/**/*.test.ts"],
          environment: "node",
          hookTimeout: 300000,
          testTimeout: 60000,
        },
      },
      {
        test: {
          // What needs no database: the settings, and the serving of the line against an in-memory one.
          name: "coding-unit",
          root: "services/coding",
          include: ["test/**/*.test.ts"],
          environment: "node",
          testTimeout: 60000,
        },
      },
      {
        test: {
          name: "coding-computer",
          root: "services/coding-computer",
          include: ["test/**/*.test.ts"],
          environment: "node",
          testTimeout: 60000,
        },
      },
      {
        test: {
          name: "finances",
          globalSetup: [financesPostgresql],
          // Files share the run's PostgreSQL, each file with its own database.
          fileParallelism: false,
          root: "services/finances",
          include: ["persistence/postgresql/test/**/*.test.ts"],
          environment: "node",
          hookTimeout: 300000,
          testTimeout: 60000,
        },
      },
      {
        test: {
          // What needs no database: the door, the tools and the rules run against an in-memory repository.
          name: "finances-unit",
          root: "services/finances",
          include: ["test/**/*.test.ts"],
          environment: "node",
          testTimeout: 60000,
        },
      },
      {
        test: {
          // Builds the image and starts it with a PostgreSQL and a Redis of its own; no number is paired.
          name: "whatsapp",
          root: "services/whatsapp",
          include: ["test/**/*.test.ts"],
          environment: "node",
          hookTimeout: 300000,
          testTimeout: 120000,
        },
      },
      {
        test: {
          name: "typescript-harness",
          root: "config/eslint",
          include: ["test/**/*.test.ts"],
          environment: "node",
          testTimeout: 120000,
        },
      },
    ],
  },
});
