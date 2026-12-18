# HSE Functions — runs each function in its own locked-down Node.js process
FROM node:24-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# The only packages functions may import (kept apart from the runtime's own packages)
FROM node:24-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4 AS fnmodules
WORKDIR /fn-modules
COPY fn-modules/package.json fn-modules/package-lock.json ./
RUN npm ci --no-audit --no-fund --omit=dev

FROM node:24-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=fnmodules /fn-modules/node_modules ./fn-modules/node_modules
COPY runtime ./runtime
# Code: owned by root, readable by everyone, writable by no one else.
# Data folders: owned by the app user (named volumes copy this ownership on first use).
RUN chmod -R a+rX,go-w /app \
 && mkdir -p /data/functions /data/logs \
 && chown node:node /data/functions /data/logs
USER node
EXPOSE 9000
CMD ["node", "dist/server.js"]
