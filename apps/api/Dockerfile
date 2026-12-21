# Sabit sürümlü çok aşamalı üretim imajı (latest yasaktır — .agents/rules/dependencies.md)
FROM node:22.14.0-alpine3.21 AS builder

WORKDIR /workspace

RUN corepack enable && corepack prepare pnpm@12.16.1 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages ./packages
COPY apps/api ./apps/api

RUN pnpm install --frozen-lockfile --ignore-scripts
RUN pnpm --filter @ledgera/api db:generate
RUN pnpm --filter @ledgera/api... build

FROM node:22.14.0-alpine3.21 AS runner

ENV NODE_ENV=production \
    API_HOST=0.0.0.0 \
    API_PORT=4000

RUN addgroup -S -g 10001 ledgera \
    && adduser -S -u 10001 -G ledgera -H -s /sbin/nologin ledgera

WORKDIR /workspace

COPY --from=builder --chown=10001:10001 /workspace/package.json ./package.json
COPY --from=builder --chown=10001:10001 /workspace/pnpm-workspace.yaml ./pnpm-workspace.yaml
COPY --from=builder --chown=10001:10001 /workspace/node_modules ./node_modules
COPY --from=builder --chown=10001:10001 /workspace/packages ./packages
COPY --from=builder --chown=10001:10001 /workspace/apps/api/package.json ./apps/api/package.json
COPY --from=builder --chown=10001:10001 /workspace/apps/api/dist ./apps/api/dist
COPY --from=builder --chown=10001:10001 /workspace/apps/api/prisma ./apps/api/prisma
COPY --from=builder --chown=10001:10001 /workspace/apps/api/node_modules ./apps/api/node_modules

USER 10001:10001

EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4000/api/v1/health/live').then((r)=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

CMD ["node", "apps/api/dist/main.js"]
