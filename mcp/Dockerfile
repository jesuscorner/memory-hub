FROM oven/bun:1.3-alpine AS builder
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY src ./src
COPY tsconfig.json ./

FROM oven/bun:1.3-alpine
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY --from=builder /app/src ./src
ENV MCP_TRANSPORT=sse
ENV MCP_SERVER_PORT=7782
EXPOSE 7782
HEALTHCHECK --interval=15s --timeout=5s --retries=3 \
  CMD wget -q -O- http://127.0.0.1:7782/healthz || exit 1
CMD ["bun", "run", "src/index.ts"]
