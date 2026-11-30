FROM ruby:3.4 AS docs
WORKDIR /build/docs/site
COPY themes/bridgetown_cinc_theme /build/themes/bridgetown_cinc_theme
COPY docs/site/Gemfile docs/site/Gemfile.lock ./
RUN bundle install
COPY docs/site/bridgetown.config.yml docs/site/container.config.yml ./
COPY docs/site/config ./config
COPY docs/site/src ./src
COPY docs/adr ../adr
RUN BRIDGETOWN_ENV=production bundle exec bridgetown build --config bridgetown.config.yml,container.config.yml

FROM node:26-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY index.html vite.config.mjs ./
COPY public ./public
COPY src ./src
COPY scripts ./scripts
COPY worker ./worker
COPY .openai ./.openai
RUN VITE_BOX_DOCS_URL=/docs/ npm run build && npm prune --omit=dev --ignore-scripts

FROM node:26-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends libarchive-tools \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /app/dist/client ./dist/client
COPY --from=docs /build/docs/site/output ./dist/client/docs
COPY --from=build /app/node_modules ./node_modules
COPY package.json ./
COPY server ./server
COPY src/catalog.js ./src/catalog.js
USER node
ENV NODE_ENV=production BOX_BIND=0.0.0.0 BOX_PORT=4174
EXPOSE 4174
CMD ["node", "server/index.mjs"]
