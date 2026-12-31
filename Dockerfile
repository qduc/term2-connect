FROM node:24-bookworm AS legacy-ui
WORKDIR /term2
RUN git init && git fetch --depth 1 https://github.com/qduc/term2.git 111bb1bb4bc50d5bf4837bdadf8254d1ceba284b && git checkout --detach FETCH_HEAD
RUN npm install -g pnpm@11.7.0 && pnpm install --frozen-lockfile && pnpm build && node scripts/build-web.mjs
WORKDIR /export
COPY package.json ./
COPY src/export-ui.ts src/ui.ts ./src/
RUN node src/export-ui.ts

FROM node:24-bookworm AS build-ui
WORKDIR /term2
RUN git init && git fetch --depth 1 https://github.com/qduc/term2.git 599af85e7eb7104d101e6380980f242c9e3c8fb5 && git checkout --detach FETCH_HEAD
RUN npm install -g pnpm@11.7.0 && pnpm install --frozen-lockfile && pnpm build && node scripts/build-web.mjs
WORKDIR /export
COPY package.json ./
COPY src/export-ui.ts src/ui.ts ./src/
RUN node src/export-ui.ts

FROM node:24-bookworm-slim AS build-relay
WORKDIR /app
COPY package*.json ./
COPY src/relay.js src/channel.js ./src/
RUN npm ci --include=dev --ignore-scripts --no-audit --no-fund && npm run build:relay

FROM node:24-bookworm-slim AS base
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY src/ src/
COPY public/ public/
COPY --from=build-relay /app/dist/browser/relay.js ./dist/browser/relay.js
COPY migrations/ migrations/
ENV NODE_ENV=production BIND=0.0.0.0 PORT=8790 CONNECT_UI=/app/ui.json
USER node

FROM base AS self-host
USER root
RUN install -d -m 700 -o node -g node /data
USER node
ENV CONNECT_DATA=/data
COPY --from=build-ui /export/ui.json ./ui.json
COPY --from=legacy-ui /export/ui.json ./ui-legacy.json
ENV CONNECT_LEGACY_UI=/app/ui-legacy.json
CMD ["node", "src/self-host.ts"]

FROM base AS managed
ARG CONNECT_REVISION
ENV CONNECT_REVISION=$CONNECT_REVISION
COPY ui*.json ./
CMD ["node", "src/cloud.ts"]
