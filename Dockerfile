FROM node:22-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app

# Install runtime dependencies for QEMU/Android virtualization & logo fetch
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    unzip \
    qemu-system-x86 \
    qemu-system-arm \
    qemu-utils \
    adb \
    && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build

# Persistent volumes for database, VM qcow2 disks, user files, logs, and Android images
VOLUME ["/app/data"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://localhost:3000/api/health || exit 1

CMD ["node", "dist-server/server.mjs"]
