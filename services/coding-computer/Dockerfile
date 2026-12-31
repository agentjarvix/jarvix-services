FROM ghcr.io/pnpm/pnpm:12.30.1@sha256:3124aecab7198bf53e203bad0cb9bb21e07840bffaad6482737bc7ec28c4a448 AS package-manager

# Installs the packages of the program, with Codex for the architecture of the image.
FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS dependencies
ARG TARGETARCH
COPY --from=package-manager /opt/pnpm /opt/pnpm
ENV PATH="/opt/pnpm:${PATH}"
WORKDIR /workspace
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY services/coding-computer/package.json ./services/coding-computer/package.json
RUN --mount=type=cache,id=jarvix-services-pnpm12-linux-${TARGETARCH},target=/var/cache/pnpm \
    pnpm --filter @agentjarvix/coding-computer... install --frozen-lockfile --store-dir /var/cache/pnpm

# The computer: what reads, fills in and makes documents, since nothing can be installed while a piece of work runs.
# LibreOffice opens and converts Word files and spreadsheets, Poppler and qpdf take PDFs apart, and Tesseract reads
# scanned paper in Portuguese and English. The Python packages are Debian's, so one source keeps all of it up to date.
FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS computer
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      ca-certificates file git jq ripgrep unzip zip \
      libreoffice-calc-nogui libreoffice-impress-nogui libreoffice-writer-nogui \
      imagemagick poppler-utils qpdf tesseract-ocr tesseract-ocr-por \
      fonts-crosextra-caladea fonts-crosextra-carlito fonts-dejavu-core fonts-liberation fonts-noto-color-emoji \
      python3 python3-docx python3-lxml python3-matplotlib python3-openpyxl python3-pandas python3-pil \
      python3-pypdf python3-reportlab \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=dependencies /workspace/node_modules ./node_modules
COPY --from=dependencies /workspace/services/coding-computer/node_modules ./services/coding-computer/node_modules
COPY config/typescript/tsconfig.base.json ./config/typescript/tsconfig.base.json
COPY services/coding-computer/package.json services/coding-computer/tsconfig.json ./services/coding-computer/
COPY services/coding-computer/src ./services/coding-computer/src
# It writes only to /tmp, so its filesystem is read-only when it runs, as the non-root `node` user.
ENV NODE_ENV=production HOME=/tmp
WORKDIR /app/services/coding-computer
USER node

ENTRYPOINT ["node", "--import", "tsx", "src/main.ts"]
