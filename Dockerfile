FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070

ARG RELEASE_VERSION=0.7.0
ARG SOURCE_REVISION
LABEL org.opencontainers.image.version=$RELEASE_VERSION \
      org.opencontainers.image.revision=$SOURCE_REVISION

ENV NODE_ENV=production RELEASE_VERSION=$RELEASE_VERSION HOST=0.0.0.0 PORT=8080
WORKDIR /app
COPY --chown=node:node . .
USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
