FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
RUN npm ci
COPY vite.config.js ./
COPY web ./web
RUN npm run build
COPY server ./server
COPY scripts ./scripts
RUN npm prune --omit=dev

FROM node:22-bookworm-slim
ENV NODE_ENV=production PORT=8080 DATA_DIR=/data BACKUP_DIR=/backup
WORKDIR /app
RUN useradd -r -u 10001 -m moil && mkdir -p /data /backup && chown moil /data /backup
COPY --from=build --chown=moil /app/node_modules ./node_modules
COPY --from=build --chown=moil /app/server ./server
COPY --from=build --chown=moil /app/scripts ./scripts
COPY --from=build --chown=moil /app/web/dist ./web/dist
COPY --chown=moil package.json ./
COPY deploy/entrypoint.sh /entrypoint.sh
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=4s CMD node -e "fetch('http://127.0.0.1:8080/api/meta').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "server/index.js"]
