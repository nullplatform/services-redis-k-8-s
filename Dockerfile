# syntax=docker/dockerfile:1
# Worker image: the redis-k8s service and the Cache browser in one worker. The agent runs it as two pins: the
# service's hands every action to the bash entrypoint, as worker-bridge does; the Cache browser's
# (CACHE_BROWSER_RESOLVERS) runs the browser's link actions and no bash. See worker/README.md.

# Stage 1: compile the worker to a static musl binary, with the bun it is tested with
# (.github/workflows/worker.yml): move both together. It runs on the builder's platform and cross-compiles.
FROM --platform=$BUILDPLATFORM oven/bun:1.4.2-alpine AS build
WORKDIR /w
COPY worker/package.json worker/bun.lock worker/.npmrc ./
RUN bun install --frozen-lockfile --production
COPY worker/src ./src
ARG TARGETARCH
RUN if [ "$TARGETARCH" = "arm64" ]; then t=bun-linux-arm64-musl; else t=bun-linux-x64-musl; fi; \
    bun build --compile --target="$t" ./src/index.ts --outfile /w/worker

# Stage 2: worker-bridge's runtime, with this worker in the place of its `worker` binary.
FROM public.ecr.aws/nullplatform/scopes/worker-bridge:2.0.9

# kubectl (every step talks to the cluster) and yq (scripts read values.yaml).
# bash, jq, np, base64 and curl ship in the base.
RUN apk add --no-cache kubectl yq-go

COPY --from=build /w/worker /usr/local/bin/worker

# --chown: np chmods the action script in place, so the tree must belong to the runtime uid.
COPY --chown=10001:10001 redis-k8s /app/pkg/redis-k8s
ENV NP_PACKAGE_NAME=redis-k8s \
    NP_SERVICE_PATH=/app/pkg/redis-k8s \
    NP_SCOPE_ENTRYPOINT=/app/pkg/redis-k8s/entrypoint/entrypoint

# Numeric so runAsNonRoot admission can verify it; worker-bridge 2.0.0+ ships this user and a writable HOME.
USER 10001:10001
