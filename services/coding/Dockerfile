FROM ghcr.io/pnpm/pnpm:12.30.1@sha256:3124aecab7198bf53e203bad0cb9bb21e07840bffaad6482737bc7ec28c4a448 AS package-manager

# Installs the packages of the service. It runs from its TypeScript sources with tsx, as `pnpm start` does.
FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS dependencies
ARG TARGETARCH
COPY --from=package-manager /opt/pnpm /opt/pnpm
ENV PATH="/opt/pnpm:${PATH}"
WORKDIR /workspace
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY services/coding/package.json ./services/coding/package.json
RUN --mount=type=cache,id=jarvix-services-pnpm12-linux-${TARGETARCH},target=/var/cache/pnpm \
    pnpm --filter @agentjarvix/coding... install --frozen-lockfile --store-dir /var/cache/pnpm

# The service: only the packages and the sources, no tests. It writes nothing, so its filesystem may be read-only, and it runs as the non-root `node` user.
FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS service
ENV NODE_ENV=production HOME=/tmp
WORKDIR /app
COPY --from=dependencies --chown=node:node /workspace/node_modules ./node_modules
COPY --from=dependencies --chown=node:node /workspace/services/coding/node_modules ./services/coding/node_modules
COPY --chown=node:node config/typescript/tsconfig.base.json ./config/typescript/tsconfig.base.json
COPY --chown=node:node services/coding/package.json services/coding/tsconfig.json ./services/coding/
COPY --chown=node:node services/coding/src ./services/coding/src
WORKDIR /app/services/coding
USER node

ENTRYPOINT ["node", "--import", "tsx", "src/main.ts"]
CMD ["serve"]
