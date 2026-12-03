FROM node:24.22.3-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig*.json ./
COPY src ./src
RUN npm run build

FROM node:24.22.3-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
# npm/corepack are only needed to install deps; removing them drops their bundled dependencies
# (undici, brace-expansion, ...) whose CVEs otherwise fail the image scan and are patched on
# npm's schedule, not ours. The upgrade: Debian's security fixes reach the base image days after the archive.
RUN apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists/* \
 && npm ci --omit=dev \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /root/.npm
COPY --from=build /app/dist ./dist
USER node
EXPOSE 3000
CMD ["node", "dist/index.js"]
