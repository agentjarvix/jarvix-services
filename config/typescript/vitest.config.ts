import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/** Starts its service once per run, unless its URL already points at a running one. */
const postgresql = fileURLToPath(
  new URL(
    "../../services/cities-of-world/persistence/postgresql/support/postgresql-test-service.ts",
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
          globalSetup: [postgresql],
          // Files share the run's PostgreSQL, each file with its own database.
          fileParallelism: false,
          root: "services/cities-of-world",
          include: ["test/**/*.test.ts"],
          environment: "node",
          hookTimeout: 300000,
          testTimeout: 60000,
        },
      },
      {
        test: {
          name: "ingestion-kit",
          globalSetup: [postgresql],
          fileParallelism: false,
          root: "libraries/ingestion-kit",
          include: ["test/**/*.test.ts"],
          environment: "node",
          hookTimeout: 300000,
          testTimeout: 60000,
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
