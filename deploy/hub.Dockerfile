# The hub alone, without agent CLIs. Built by hub.compose.yaml, see hub.md.
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/pi-web
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY . .
RUN npm run postinstall && npm rebuild node-pty \
    && NEXT_TELEMETRY_DISABLED=1 NODE_OPTIONS=--max-old-space-size=4096 npm run build
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOME=/var/lib/pi-hub
CMD ["node", "server/hub/hub-server.cjs", "start", "-H", "127.0.0.1", "-p", "30140"]
