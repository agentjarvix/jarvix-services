import { defineConfig } from "vitest/config";

/** Only the tests that need Chromium, so that the image of the tests does not need the other services. */
export default defineConfig({
  test: {
    name: "web-browser-chromium",
    root: ".",
    include: ["test/chromium/**/*.test.ts"],
    environment: "node",
    hookTimeout: 120000,
    testTimeout: 120000,
  },
});
