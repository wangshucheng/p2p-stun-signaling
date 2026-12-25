FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production

# Zero runtime dependencies: copy the source tree directly.
COPY package.json server.js ./
COPY config ./config
COPY src ./src
COPY public ./public
COPY scripts ./scripts

RUN mkdir -p /app/data && chown node:node /app/data
VOLUME ["/app/data"]

EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8000/api/health || exit 1

USER node
CMD ["node", "server.js"]