FROM node:22.14.0-bookworm-slim AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM oven/bun:1.4.3 AS build
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY src ./src
COPY scripts/build.mjs ./scripts/build.mjs
COPY package.json release.json ./
RUN bun scripts/build.mjs

FROM oven/bun:1.4.3 AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build --chown=bun:bun /app/dist/native-compiled.js ./dist/native-compiled.js
COPY licenses ./licenses
USER bun
EXPOSE 3000
CMD ["bun", "--no-install", "dist/native-compiled.js"]
