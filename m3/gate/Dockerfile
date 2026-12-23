# Trusted dependencies and runtime probe only. No PR files in the image.
FROM node:24-bookworm@sha256:94e2ee3f505eff24c7ce2b866a6df9285f9652c42c9beefd1070ec3effc13e1f
WORKDIR /tools
ENV PLAYWRIGHT_BROWSERS_PATH=/browsers
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund && \
    apt-get update && apt-get install -y --no-install-recommends zip unzip && \
    node node_modules/@playwright/test/cli.js install --with-deps chromium firefox && \
    chmod -R a+rX /browsers
ARG GATE_UID=1000
RUN usermod --uid "$GATE_UID" --home /tmp/home node
COPY preflight.cjs ./
ENV TMPDIR=/tmp XDG_RUNTIME_DIR=/tmp/runtime
USER node
