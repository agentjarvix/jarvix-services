FROM ghcr.io/pnpm/pnpm:12.30.1@sha256:3124aecab7198bf53e203bad0cb9bb21e07840bffaad6482737bc7ec28c4a448 AS package-manager

# Installs the packages of the service. It runs from its TypeScript sources with tsx, as `pnpm start` does.
FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS dependencies
ARG TARGETARCH
COPY --from=package-manager /opt/pnpm /opt/pnpm
ENV PATH="/opt/pnpm:${PATH}"
WORKDIR /workspace
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY services/cities-of-world/package.json ./services/cities-of-world/package.json
COPY vendor ./vendor
RUN --mount=type=cache,id=jarvix-services-pnpm12-linux-${TARGETARCH},target=/var/cache/pnpm \
    pnpm --filter @agentjarvix/cities-of-world... install --frozen-lockfile --store-dir /var/cache/pnpm

# Only the packages and the sources of the service: no tests.
FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS service
ENV NODE_ENV=production
WORKDIR /app
COPY --from=dependencies --chown=node:node /workspace/node_modules ./node_modules
COPY --from=dependencies --chown=node:node /workspace/services/cities-of-world/node_modules ./services/cities-of-world/node_modules
COPY --chown=node:node config/typescript/tsconfig.base.json ./config/typescript/tsconfig.base.json
COPY --chown=node:node services/cities-of-world/package.json services/cities-of-world/tsconfig.json ./services/cities-of-world/
COPY --chown=node:node services/cities-of-world/src ./services/cities-of-world/src
WORKDIR /app/services/cities-of-world
USER node

# The command is the kind of work, as in src/main.ts.
ENTRYPOINT ["node", "--import", "tsx", "src/main.ts"]
CMD ["serve"]
