FROM node:24.24.0-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig*.json ./
COPY src ./src
RUN npm run build

FROM node:24.24.0-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
# npm/corepack are only needed to install deps; removing them drops their bundled dependencies
# (undici, brace-expansion, ...) whose CVEs otherwise fail the image scan and are patched on
# npm's schedule, not ours. The upgrade: Debian's security fixes reach the base image days after the archive.
# DEBIAN_ARCHIVE (CI: .github/debian-archive.sh) changes when the Debian archives do (about daily), so a cached
# upgrade layer, and the npm ci with it, is rebuilt then instead of keeping the packages of its first build.
ARG DEBIAN_ARCHIVE=unset
RUN echo "Debian archive: ${DEBIAN_ARCHIVE}" && apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists/* \
 && npm ci --omit=dev \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /root/.npm
COPY --from=build /app/dist ./dist
USER node
EXPOSE 3000
CMD ["node", "dist/index.js"]
