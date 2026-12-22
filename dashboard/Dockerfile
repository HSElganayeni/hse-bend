# HSE Dashboard — builds the React client and the Node.js server into one small image
FROM node:24-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4 AS client
WORKDIR /client
COPY client/package.json client/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY client/ ./
RUN npm run build

FROM node:24-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4 AS server
WORKDIR /app
COPY server/package.json server/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY server/tsconfig.json ./
COPY server/src ./src
RUN npm run build && npm prune --omit=dev && chmod -R a+rX,go-w node_modules

FROM node:24-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4
ENV NODE_ENV=production
# pg_dump / psql (same major version as the database): backups before promoting, copying structure
RUN apk add --no-cache postgresql17-client
WORKDIR /app
COPY --from=server /app/package.json ./
COPY --from=server /app/node_modules ./node_modules
COPY --from=server /app/dist ./dist
COPY --from=client /client/dist ./public
# The database setup and upgrades, used to set up new project environments (docs/TECHNICAL.md).
COPY --from=db database.sql ./db/database.sql
COPY --from=db migrations ./db/migrations
# Owned by root, readable by everyone, writable by no one else.
# Data folders for functions belong to the app user (volumes copy this on first use).
# (node_modules got its rights above: changing thousands of files again here takes minutes)
RUN chmod a+rx,go-w . && chmod -R a+rX,go-w package.json dist public db \
 && mkdir -p /data/functions /data/function-logs /data/backups \
 && chown node:node /data/functions /data/function-logs /data/backups \
 && chmod 700 /data/backups
USER node
EXPOSE 3000
CMD ["node", "dist/server.js"]
