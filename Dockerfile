FROM node:22-bookworm-slim AS base
# Prisma's query engine links against OpenSSL; slim images don't ship it.
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl \
  && rm -rf /var/lib/apt/lists/*
RUN npm install -g pnpm@12.23.0
WORKDIR /app

FROM base AS build
# Manifests first so the dependency layer is reused when only source changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
COPY packages/core/package.json packages/core/
COPY packages/contracts/package.json packages/contracts/
COPY packages/db/package.json packages/db/
COPY packages/testing/package.json packages/testing/
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm turbo run build --filter=@lomi/db... --filter=@lomi/api... --filter=@lomi/worker...

FROM build AS setup
USER node
WORKDIR /app/packages/db
CMD ["sh", "-c", "./node_modules/.bin/prisma migrate deploy && node dist/seed.js"]

FROM build AS api
USER node
WORKDIR /app/apps/api
EXPOSE 3000
CMD ["node", "dist/main.js"]

FROM build AS worker
USER node
WORKDIR /app/apps/worker
CMD ["node", "dist/main.js"]

FROM build AS web-build
RUN pnpm turbo run build --filter=@lomi/web...

# Static files only; nginx also proxies /api so the browser stays on one origin.
FROM nginxinc/nginx-unprivileged:1.27-alpine AS web
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=web-build /app/apps/web/dist /usr/share/nginx/html
EXPOSE 8080
