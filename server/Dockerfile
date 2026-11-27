# ====================
# Build Stage
# ====================
FROM node:22-alpine AS builder

# Install pnpm
RUN npm install -g pnpm@10.30.3

WORKDIR /app

# Copy package files
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

# Install dependencies (including dev dependencies for build)
RUN pnpm install --frozen-lockfile

# Copy source code
COPY . .

# Generate Prisma Client (dummy URL satisfies Prisma 7 env validation at generate time)
RUN DATABASE_URL=postgresql://x:x@x:5432/x pnpm prisma generate

# Build TypeScript
RUN pnpm build

# ====================
# Production Dependencies Stage
# ====================
FROM node:22-alpine AS prod-deps

RUN npm install -g pnpm@10.30.3

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

# A fresh --prod install instead of `pnpm prune --prod`: prune can leave the
# generated Prisma client behind in a virtual-store dir that no longer matches.
RUN pnpm install --frozen-lockfile --prod

COPY prisma ./prisma
COPY prisma.config.ts ./prisma.config.ts

# prisma is a runtime dependency (deploy runs `prisma migrate deploy` in this image)
RUN DATABASE_URL=postgresql://x:x@x:5432/x node_modules/.bin/prisma generate

# ====================
# Production Stage
# ====================
FROM node:22-alpine

# Install dumb-init for proper signal handling
RUN apk add --no-cache dumb-init

# Create non-root user
RUN addgroup -g 1001 -S nodejs && \
    adduser -S nodejs -u 1001

WORKDIR /app

# --chown on COPY: a trailing `chown -R` would rewrite every node_modules file
# into a second layer and roughly double the image size.
COPY --chown=nodejs:nodejs package.json ./

# Production dependencies only (includes generated Prisma client)
COPY --from=prod-deps --chown=nodejs:nodejs /app/node_modules ./node_modules
COPY --from=builder --chown=nodejs:nodejs /app/dist ./dist
COPY --from=builder --chown=nodejs:nodejs /app/prisma ./prisma
COPY --from=builder --chown=nodejs:nodejs /app/prisma.config.ts ./prisma.config.ts

# Uploads mountpoint must exist and be owned by nodejs before first mount so
# the named volume inherits ownership (empty-volume copy-up).
RUN mkdir -p uploads && chown nodejs:nodejs /app uploads

# Switch to non-root user
USER nodejs

# Declared last so a new commit sha only invalidates the final layer
ARG GIT_SHA=unknown
ENV GIT_SHA=$GIT_SHA

# Expose port
EXPOSE 3000

# Health check
HEALTHCHECK --interval=30s --timeout=3s --start-period=40s --retries=3 \
  CMD node -e "require('http').get('http://localhost:3000/health', (r) => {process.exit(r.statusCode === 200 ? 0 : 1)})"

# Use dumb-init to handle signals properly
ENTRYPOINT ["dumb-init", "--"]

# Start application
CMD ["node", "dist/server.js"]
