ARG STU_ID=230270
ARG STU_VARIANT=32
ARG GITHUB_USERNAME=peacewxrld
ARG APP_VERSION=bootstrap

FROM node:22-alpine AS build
WORKDIR /opt/smarthome
COPY package.json package-lock.json ./
COPY server.js redis-client.js ./
COPY tests ./tests
RUN npm ci --ignore-scripts && npm run check && npm test

FROM node:22-alpine AS runtime
ARG STU_ID=230270
ARG STU_VARIANT=32
ARG GITHUB_USERNAME=peacewxrld
ARG APP_VERSION=bootstrap
LABEL org.bstu.student.id="${STU_ID}" \
      org.bstu.student.github="${GITHUB_USERNAME}" \
      org.bstu.variant="${STU_VARIANT}" \
      org.bstu.course="RSIOT" \
      org.bstu.slug="${STU_ID}-v${STU_VARIANT}" \
      org.bstu.student.slug="${STU_ID}-v${STU_VARIANT}" \
      org.bstu.app.version="${APP_VERSION}" \
      org.opencontainers.image.source="https://github.com/peacewxrld/smarthome-alerts-app" \
      org.opencontainers.image.revision="${APP_VERSION}"
ENV NODE_ENV=production \
    PORT=8112 \
    STU_ID=${STU_ID} \
    STU_VARIANT=${STU_VARIANT} \
    GITHUB_USERNAME=${GITHUB_USERNAME} \
    COURSE=RSIOT \
    APP_VERSION=${APP_VERSION}
WORKDIR /app
COPY --from=build --chown=65532:65532 /opt/smarthome/package.json ./package.json
COPY --from=build --chown=65532:65532 /opt/smarthome/server.js /opt/smarthome/redis-client.js ./
USER 65532:65532
EXPOSE 8112
STOPSIGNAL SIGTERM
CMD ["node", "server.js"]
