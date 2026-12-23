# syntax=docker/dockerfile:1
# Build stage: compile the server and client.
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --ignore-scripts
COPY tsconfig*.json vite.config.ts ./
COPY src ./src
COPY sdk ./sdk
COPY scripts ./scripts
RUN npm run build

# Runtime stage: Chromium plus the compiled app. Runs as the unprivileged "node" user.
FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production \
    PUPPETEER_SKIP_DOWNLOAD=1 \
    CHROMIUM_PATH=/usr/bin/chromium \
    CHROMIUM_NO_SANDBOX=true \
    DATA_DIR=/data \
    SCRIPTS_DIR=/data/scripts \
    HOST=0.0.0.0 \
    PORT=8765
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-liberation fonts-noto-color-emoji ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY sdk ./sdk
COPY examples ./examples
# Command-line tools: npm run backup|restore|retention|token run the compiled dist/server/cli/*.js here.
COPY scripts/run-cli.mjs scripts/vr-ci.mjs ./scripts/
RUN mkdir -p /data/scripts && chown -R node:node /data /app
USER node
VOLUME ["/data"]
EXPOSE 8765
# Probes over HTTPS when TLS is configured; the local self-signed certificate is not verified for this loopback check only.
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s CMD NODE_TLS_REJECT_UNAUTHORIZED=0 node -e "fetch((process.env.TLS_CERT_FILE?'https':'http')+'://127.0.0.1:'+(process.env.PORT||8765)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server/index.js"]
