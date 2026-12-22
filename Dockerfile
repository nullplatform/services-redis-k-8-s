# syntax=docker/dockerfile:1
# Worker image: the bridge runs the entrypoint on every action.
FROM public.ecr.aws/nullplatform/scopes/worker-bridge:2.0.11

# kubectl (every step talks to the cluster) and yq (scripts read values.yaml).
# bash, jq, np, base64 and curl ship in the base.
RUN apk add --no-cache kubectl yq-go

# --chown: np chmods the action script in place, so the tree must belong to the runtime uid.
COPY --chown=10001:10001 . /app/pkg
ENV NP_PACKAGE_NAME=redis-k8s \
    NP_SERVICE_PATH=/app/pkg/redis-k8s \
    NP_SCOPE_ENTRYPOINT=/app/pkg/redis-k8s/entrypoint/entrypoint

# Numeric so runAsNonRoot admission can verify it; worker-bridge 2.0.0+ ships this user and a writable HOME.
USER 10001:10001
