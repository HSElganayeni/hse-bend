# HSE gateway — official unprivileged nginx + the CORS allow-list and trusted-proxy generators.
FROM nginxinc/nginx-unprivileged:1.28-alpine@sha256:7377697a821c131a924a7105fafbe7414db4e9fcc77a6f08f776f33f141ec3f8
USER root
COPY entrypoint/40-hse-cors-origins.sh /docker-entrypoint.d/40-hse-cors-origins.sh
COPY entrypoint/41-hse-real-ip.sh /docker-entrypoint.d/41-hse-real-ip.sh
RUN chmod 755 /docker-entrypoint.d/40-hse-cors-origins.sh /docker-entrypoint.d/41-hse-real-ip.sh
USER 101
