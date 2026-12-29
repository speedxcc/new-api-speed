FROM node:24-slim
LABEL io.speedfaster.native-trace="1" io.speedfaster.dynamic-routes="1"
WORKDIR /opt/risk
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --omit=dev --no-audit --no-fund && mkdir /state /policy && chown node:node /state /policy
COPY --chown=node:node *.mjs ./
COPY --chown=node:node ops/*.mjs ./ops/
USER node
CMD ["node","worker.mjs"]
