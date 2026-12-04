# syntax=docker/dockerfile:1
# Pinned by digest so the base image can't change underneath the tag;
# Dependabot bumps the digest when node:24-alpine is updated.
FROM node:24-alpine@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c

ENV NODE_ENV=production \
    PORT=4747 \
    HOST=0.0.0.0 \
    HTML_DIR=/content \
    COMMENTS_DIR=/comments

WORKDIR /app

COPY package.json package-lock.json ./
# Optional: build with `--secret id=npmrc,src=<path to .npmrc>` to install
# through a private registry or proxy. The file is mounted only for this step
# and never stored in a layer; the cache mount keeps npm's download cache out
# of the image too. Without the secret, packages come from the public registry.
# The repo's .npmrc isn't copied in, so --ignore-scripts repeats its
# ignore-scripts=true: no install scripts run.
RUN --mount=type=secret,id=npmrc,target=/root/.npmrc,required=false \
    --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --ignore-scripts

COPY server.js LICENSE README.md ./
COPY lib/ ./lib/
COPY public/ ./public/

# License texts of every bundled dependency, npm and vendored, for reviewers.
COPY scripts/third-party-notices.js ./scripts/
RUN node scripts/third-party-notices.js > THIRD_PARTY_NOTICES.md && rm -r scripts

# /content is the served directory (mount your files here, read-only is fine);
# /comments holds the comment JSON and must be writable.
RUN mkdir -p /content /comments && chown node:node /content /comments

USER node
EXPOSE 4747

# /health is always served at the root, even with BASE_PATH set.
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO /dev/null "http://127.0.0.1:${PORT}/health" || exit 1

CMD ["node", "server.js"]
