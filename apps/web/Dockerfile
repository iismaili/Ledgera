# Sabit sürümlü çok aşamalı Next.js üretim imajı (latest yasaktır — .agents/rules/dependencies.md)
FROM node:22.14.0-alpine3.21 AS builder

WORKDIR /workspace

RUN corepack enable && corepack prepare pnpm@12.16.1 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages ./packages
COPY apps/web ./apps/web

RUN pnpm install --frozen-lockfile --ignore-scripts
RUN pnpm --filter @ledgera/web... build

FROM node:22.14.0-alpine3.21 AS runner

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0

RUN addgroup -S -g 10001 ledgera \
    && adduser -S -u 10001 -G ledgera -H -s /sbin/nologin ledgera

WORKDIR /workspace

COPY --from=builder --chown=10001:10001 /workspace/package.json ./package.json
COPY --from=builder --chown=10001:10001 /workspace/pnpm-workspace.yaml ./pnpm-workspace.yaml
COPY --from=builder --chown=10001:10001 /workspace/node_modules ./node_modules
COPY --from=builder --chown=10001:10001 /workspace/packages ./packages
COPY --from=builder --chown=10001:10001 /workspace/apps/web/package.json ./apps/web/package.json
COPY --from=builder --chown=10001:10001 /workspace/apps/web/next.config.ts ./apps/web/next.config.ts
COPY --from=builder --chown=10001:10001 /workspace/apps/web/public ./apps/web/public
COPY --from=builder --chown=10001:10001 /workspace/apps/web/.next ./apps/web/.next
COPY --from=builder --chown=10001:10001 /workspace/apps/web/node_modules ./apps/web/node_modules

USER 10001:10001

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health').then((r)=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

CMD ["node", "apps/web/node_modules/next/dist/bin/next", "start", "apps/web", "-p", "3000", "-H", "0.0.0.0"]
