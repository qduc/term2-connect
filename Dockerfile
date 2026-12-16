FROM node:24-bookworm AS build-ui
WORKDIR /term2
RUN git init && git fetch --depth 1 https://github.com/qduc/term2.git 0f1b05adb638734e1f340538a7144daf2b70f322 && git checkout --detach FETCH_HEAD
RUN npm install -g pnpm@11.7.0 && pnpm install --frozen-lockfile && pnpm build && node scripts/build-web.mjs
WORKDIR /export
COPY package.json ./
COPY src/export-ui.ts src/ui.ts ./src/
RUN node src/export-ui.ts

FROM node:24-bookworm-slim AS base
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY src/ src/
COPY public/ public/
COPY migrations/ migrations/
ENV NODE_ENV=production BIND=0.0.0.0 PORT=8790 CONNECT_UI=/app/ui.json
USER node

FROM base AS self-host
USER root
RUN install -d -m 700 -o node -g node /data
USER node
ENV CONNECT_DATA=/data
COPY --from=build-ui /export/ui.json ./ui.json
CMD ["node", "src/self-host.ts"]

FROM base AS managed
ARG CONNECT_REVISION
ENV CONNECT_REVISION=$CONNECT_REVISION
COPY ui.json ./ui.json
CMD ["node", "src/cloud.ts"]
