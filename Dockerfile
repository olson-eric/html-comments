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

# No npm dependencies: the app runs on Node.js built-ins plus the PDF.js
# vendored in public/, so there is nothing to install and nothing fetched from
# a registry at build time.
COPY package.json package-lock.json server.js LICENSE README.md ./
COPY lib/ ./lib/
COPY public/ ./public/

# License texts of the bundled third-party code (the vendored PDF.js), for reviewers.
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
