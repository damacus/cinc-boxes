FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY index.html vite.config.mjs ./
COPY public ./public
COPY src ./src
COPY scripts ./scripts
COPY worker ./worker
COPY .openai ./.openai
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM node:22-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends libarchive-tools \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /app/dist/client ./dist/client
COPY --from=build /app/node_modules ./node_modules
COPY package.json ./
COPY server ./server
COPY src/catalog.js ./src/catalog.js
USER node
ENV NODE_ENV=production BOX_BIND=0.0.0.0 BOX_PORT=4174
EXPOSE 4174
CMD ["node", "server/index.mjs"]
