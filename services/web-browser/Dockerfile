FROM ghcr.io/pnpm/pnpm:12.30.1@sha256:3124aecab7198bf53e203bad0cb9bb21e07840bffaad6482737bc7ec28c4a448 AS package-manager

# Installs the packages of the service. It runs from its TypeScript sources with tsx, as `pnpm start` does.
FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS dependencies
ARG TARGETARCH
COPY --from=package-manager /opt/pnpm /opt/pnpm
ENV PATH="/opt/pnpm:${PATH}"
WORKDIR /workspace
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY services/web-browser/package.json ./services/web-browser/package.json
RUN --mount=type=cache,id=jarvix-services-pnpm12-linux-${TARGETARCH},target=/var/cache/pnpm \
    pnpm --filter @agentjarvix/web-browser... install --frozen-lockfile --store-dir /var/cache/pnpm

# The browser: Chromium's headless shell, at the revision that playwright-core, pinned in package.json, asks for, with the
# system libraries it needs. It is installed once, here, and read-only afterwards.
FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS browser
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /app
COPY --from=dependencies /workspace/services/web-browser/node_modules/playwright-core ./playwright-core
RUN node ./playwright-core/cli.js install --with-deps --only-shell chromium \
    && rm -rf /var/lib/apt/lists/* ./playwright-core \
    && chmod -R a+rX /ms-playwright

# The tests that need Chromium, run on a devbox through test/chromium/run-on-devbox.sh. Never deployed.
FROM browser AS test
ENV NODE_ENV=development HOME=/tmp
COPY --from=package-manager /opt/pnpm /opt/pnpm
ENV PATH="/opt/pnpm:${PATH}"
WORKDIR /workspace
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY services/web-browser/package.json ./services/web-browser/package.json
RUN pnpm --filter @agentjarvix/web-browser... --workspace-root install --frozen-lockfile
COPY services/web-browser ./services/web-browser
# The test runner writes next to its config and in its cache.
COPY config/typescript/tsconfig.base.json ./config/typescript/tsconfig.base.json
RUN chown -R node:node /workspace
USER node
WORKDIR /workspace/services/web-browser
CMD ["pnpm", "exec", "vitest", "run", "--config", "test/chromium/vitest.config.ts"]

# The service: only the packages and the sources, no tests. It writes only to /tmp and /dev/shm, so its filesystem may be
# read-only, and it runs as the non-root `node` user.
FROM browser AS service
ENV NODE_ENV=production HOME=/tmp PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /app
COPY --from=dependencies --chown=node:node /workspace/node_modules ./node_modules
COPY --from=dependencies --chown=node:node /workspace/services/web-browser/node_modules ./services/web-browser/node_modules
COPY --chown=node:node config/typescript/tsconfig.base.json ./config/typescript/tsconfig.base.json
COPY --chown=node:node services/web-browser/package.json services/web-browser/tsconfig.json ./services/web-browser/
COPY --chown=node:node services/web-browser/src ./services/web-browser/src
WORKDIR /app/services/web-browser
USER node

ENTRYPOINT ["node", "--import", "tsx", "src/main.ts"]
CMD ["serve"]
