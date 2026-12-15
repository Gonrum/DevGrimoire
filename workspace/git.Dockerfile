# Git service for workspaces (T-545): the only place a Git token is used.
# Own container, own UID (10002), no shell tooling beyond git — see
# server/git-service.js for the protocol and the reasoning.
FROM node:22-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
        git \
        ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# UID 10002: not the workspace user (10001), so no workspace process can
# read this service's /proc entries or files. /staging is the stage volume;
# created here (and in the sidecar image) with this owner so a fresh named
# volume starts out writable for this UID whichever container mounts it first.
RUN useradd --no-create-home --uid 10002 --shell /usr/sbin/nologin dggit \
    && install -d -o 10002 -g 10002 -m 0755 /staging

WORKDIR /app
# Root-owned and read-only for the service user: it cannot swap its helper.
COPY server/git-service.js server/git-credential-dg.sh ./
RUN chmod 0644 git-service.js && chmod 0755 git-credential-dg.sh

USER dggit
ENV NODE_ENV=production \
    PORT=9100 \
    STAGING_ROOT=/staging \
    WORKSPACE_ROOT=/workspaces

EXPOSE 9100
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
    CMD ["node", "-e", "fetch('http://localhost:9100/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

CMD ["node", "git-service.js"]
