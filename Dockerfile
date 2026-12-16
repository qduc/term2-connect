FROM node:24-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY src/ src/
COPY public/ public/
COPY migrations/ migrations/
COPY ui.json ./ui.json
ENV NODE_ENV=production BIND=0.0.0.0 PORT=8790 CONNECT_UI=/app/ui.json
USER node
CMD ["node", "src/cloud.ts"]
