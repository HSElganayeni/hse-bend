# HSE - BEnd — database image
# Init scripts and upgrade migrations are baked into the image (not mounted from the host),
# so file permissions on the host machine can't break setup.
FROM postgres:17-alpine@sha256:69bacad2d537e24ac7f3e54cf875c3f0c2e8a985a40db3f63d27ab777748cd67

# Point-in-time backups (pgBackRest, open source). The repository folder is a Docker volume;
# it's created here so the volume gets the postgres owner.
RUN apk add --no-cache pgbackrest \
 && mkdir -p /var/lib/pgbackrest \
 && chown postgres:postgres /var/lib/pgbackrest \
 && chmod 700 /var/lib/pgbackrest
COPY --chmod=0644 pitr/pgbackrest.conf /etc/pgbackrest/pgbackrest.conf
COPY --chmod=0755 pitr/hse-pitr pitr/hse-pgbackrest-archive /usr/local/bin/

COPY --chmod=0755 init/ /docker-entrypoint-initdb.d/
COPY --chmod=0644 database.sql /hse-db-setup.sql
COPY --chmod=0755 migrate.sh /usr/local/bin/hse-migrate
COPY --chmod=0755 migrations/ /hse-migrations/
