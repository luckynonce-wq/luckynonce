FROM node:22-alpine

WORKDIR /app

RUN mkdir -p /app/data && chown -R node:node /app

COPY --chown=node:node package.json LICENSE ./
COPY --chown=node:node src ./src
COPY --chown=node:node shared ./shared
COPY --chown=node:node public ./public
COPY --chown=node:node scripts ./scripts

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    STRATUM_HOST=0.0.0.0 \
    STRATUM_PORT=3333

USER node

EXPOSE 8080 3333

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/server.js"]
