# HSE - BEnd test runner (dev/test instances only; started by tests/run.sh)
FROM node:24-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4
WORKDIR /tests
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund --omit=dev
COPY *.mjs ./
RUN chmod -R a+rX,go-w /tests
USER node
ENTRYPOINT ["node", "run-all.mjs"]
