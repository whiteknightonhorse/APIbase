# APIbase.pro — Multi-stage Dockerfile (§12.194, §12.219)
# Produces minimal Node.js image with non-root appuser:1001.

# ---------------------------------------------------------------------------
# Stage 1: Build
# ---------------------------------------------------------------------------
FROM node:24-alpine AS builder

WORKDIR /app

# Install dependencies first (layer cache)
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --legacy-peer-deps

# Copy Prisma schema and generate client
COPY prisma/ ./prisma/
RUN npx prisma generate

# Copy source and build
COPY tsconfig.json tsconfig.tools.json ./
COPY src/ ./src/
# T-INT-05: `npm run build` also parses/hashes the legal documents
COPY static/legal/ ./static/legal/
COPY static/terms.html static/privacy.html ./static/
COPY static/integrator/ ./static/integrator/
COPY scripts/shop/ ./scripts/shop/
RUN npm run build

# ---------------------------------------------------------------------------
# Stage 2: Production dependencies
# ---------------------------------------------------------------------------
FROM node:24-alpine AS deps

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --legacy-peer-deps && \
    npm install --no-save --legacy-peer-deps prisma@6

COPY prisma/ ./prisma/
RUN ./node_modules/.bin/prisma generate

# ---------------------------------------------------------------------------
# Stage 3: Runtime
# ---------------------------------------------------------------------------
FROM node:24-alpine AS runtime

# Create non-root user (§12.219)
RUN addgroup -g 1001 appgroup && \
    adduser -u 1001 -G appgroup -s /bin/sh -D appuser

WORKDIR /app

# Copy production node_modules
COPY --from=deps /app/node_modules ./node_modules

# Copy compiled output
COPY --from=builder /app/dist ./dist
# T-0986: operator scripts compiled by npm run build (scripts/shop/moderation-human.sh runs them)
COPY --from=builder /app/dist-tools ./dist-tools
# tools build keeps src/ under dist-tools/, so the compiled moderation code resolves ../../../config to dist-tools/config
COPY config/integrator/prohibited-categories.json ./dist-tools/config/integrator/prohibited-categories.json

# Copy Prisma schema + generated client for runtime
COPY --from=deps /app/prisma ./prisma
COPY --from=deps /app/node_modules/.prisma ./node_modules/.prisma

# Copy migration files, scripts, config, and Lua scripts for entrypoint
COPY prisma/migrations ./prisma/migrations
COPY scripts/ ./scripts/
COPY config/ ./config/
COPY static/legal/ ./static/legal/
COPY static/terms.html static/privacy.html ./static/
COPY static/integrator/ ./static/integrator/
# T-INT-19: sync-counts baseline read by src/shop/integrator/tokens.ts (merchants_count)
COPY static/.well-known/mcp.json ./static/.well-known/mcp.json
COPY lua/ ./lua/
COPY docker/entrypoint.sh ./entrypoint.sh

# Package.json needed for prisma CLI
COPY package.json ./

RUN chmod +x ./entrypoint.sh && \
    chown -R 1001:1001 /app

USER 1001:1001

EXPOSE 3000 3001 3002

ENTRYPOINT ["./entrypoint.sh"]
