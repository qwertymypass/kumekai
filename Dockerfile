# Сборка идёт на процессоре машины, а библиотеки берутся для процессора образа: так образ для
# чужой архитектуры собирается без эмуляции
FROM --platform=$BUILDPLATFORM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && mkdir -p /empty

FROM --platform=$BUILDPLATFORM node:22-bookworm-slim AS modules
ARG TARGETARCH
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --os=linux --libc=glibc --cpu=$([ "$TARGETARCH" = amd64 ] && echo x64 || echo "$TARGETARCH")

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production PORT=4400 DATABASE_PATH=/data/kumekai.duckdb
COPY --from=build /app/package.json ./
COPY --from=modules /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/migrations ./migrations
COPY --from=build /app/plugin ./plugin
# без постоянного тома в /data база исчезнет вместе с контейнером
COPY --from=build --chown=node:node /empty /data
VOLUME /data
USER node
EXPOSE 4400
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/server/main.js"]
