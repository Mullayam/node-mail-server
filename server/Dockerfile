# One image per service, each holding only the code that service loads:
#   docker build --target inbound|outbound|bounce server
# With no --target, the image runs all three in one process.
# Bun installs and builds, Node runs: STARTTLS on a server hangs under Bun 1.3.6.
FROM oven/bun:1.3.6-slim AS deps
WORKDIR /app
COPY package.json bun.lockb ./
RUN bun install --production

FROM oven/bun:1.3.6-slim AS build
WORKDIR /app
COPY package.json bun.lockb ./
RUN bun install
COPY tsconfig*.json ./
COPY src ./src
RUN bun node_modules/typescript/bin/tsc -p tsconfig.inbound.json --outDir out/inbound \
 && bun node_modules/typescript/bin/tsc -p tsconfig.outbound.json --outDir out/outbound \
 && bun node_modules/typescript/bin/tsc -p tsconfig.bounce.json --outDir out/bounce \
 && bun node_modules/typescript/bin/tsc -p tsconfig.json --outDir out/all

FROM node:24-bookworm-slim AS base
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY config ./config

FROM base AS inbound
COPY --from=build /app/out/inbound ./build
EXPOSE 25
CMD ["node", "build/inbound.js"]

FROM base AS outbound
COPY --from=build /app/out/outbound ./build
EXPOSE 587 8080
CMD ["node", "build/outbound.js"]

FROM base AS bounce
COPY --from=build /app/out/bounce ./build
EXPOSE 2525 8025
CMD ["node", "build/bounce.js"]

FROM base AS all
COPY --from=build /app/out/all ./build
COPY public ./public
EXPOSE 25 587 2525 8025 8080
CMD ["node", "build/main.js"]
