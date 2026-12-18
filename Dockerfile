# 最小権限サンドボックス（設計: docs/security-throughput-plan.md S4）。起動は compose.yaml から。
FROM docker.io/library/node:24-bookworm-slim

# 実モデルを pi の CLI 経由で呼ぶため、pi を入れる。モックだけで使うなら --build-arg INSTALL_PI=0
ARG INSTALL_PI=1
ARG PI_PACKAGE=@earendil-works/pi-coding-agent
ARG PI_VERSION=1.8.0
ENV NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false
RUN if [ "$INSTALL_PI" = "1" ]; then npm install -g "${PI_PACKAGE}@${PI_VERSION}" && npm cache clean --force; fi

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY config ./config
COPY docker/entrypoint.sh /usr/local/bin/brainstorm
# アプリのファイルは root 所有で読み取り専用。node ユーザが書けるのは data/ だけ。
RUN chmod -R a-w /app/src /app/config /app/node_modules \
  && mkdir -p /app/data && chown node:node /app/data \
  && chmod 0555 /usr/local/bin/brainstorm

USER node
ENV HOME=/tmp/home BRAINSTORM_PRINCIPAL=sandbox NODE_ENV=production
VOLUME ["/app/data"]
ENTRYPOINT ["/usr/local/bin/brainstorm"]
CMD ["--help"]
