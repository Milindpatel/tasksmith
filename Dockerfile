# syntax=docker/dockerfile:1
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json ./
RUN npm install --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
RUN mkdir -p /data/blobs && chown -R node:node /data
USER node
ENV TSM_DATA_DIR=/data/blobs PORT=4848
EXPOSE 4848
HEALTHCHECK --interval=10s --timeout=3s CMD wget -qO- http://127.0.0.1:4848/healthz || exit 1
CMD ["node", "dist/server/main.js"]
