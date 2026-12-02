# Stage 1: build frontend
FROM node:22-alpine AS frontend-build
WORKDIR /build
COPY frontend/package*.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

# Stage 2: production server
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=3000

COPY backend/src ./src
COPY backend/scripts ./scripts
COPY --from=frontend-build /build/dist ./public

RUN chown -R node:node /app

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node scripts/healthcheck.mjs

CMD ["node", "src/server.mjs"]
