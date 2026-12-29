FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git openssh-client curl procps ripgrep python3 make g++ tini fontconfig fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*
ARG CODEX_VERSION=0.160.0
ARG CLAUDE_VERSION=2.1.287
RUN npm install -g @openai/codex@${CODEX_VERSION} @anthropic-ai/claude-code@${CLAUDE_VERSION} && npm cache clean --force
WORKDIR /opt/pi-web
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts && npm cache clean --force
COPY . .
RUN npm run postinstall && npm rebuild node-pty \
    && NEXT_TELEMETRY_DISABLED=1 NODE_OPTIONS=--max-old-space-size=4096 npm run build \
    && rm -rf .next/cache
# No NODE_ENV: Next sets it for itself, while agents would inherit it and `npm install` skip devDependencies.
ENV NEXT_TELEMETRY_DISABLED=1 HOME=/home/node
USER 1000:1000
EXPOSE 30141
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "server/launch.cjs", "start", "-H", "127.0.0.1", "-p", "30141"]
