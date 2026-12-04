FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev && mkdir -p portal

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=staging MOIL_RUN_MODE=railway-staging
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/portal ./portal
COPY package.json ./
USER node
CMD ["node", "dist/index.js"]
