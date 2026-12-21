FROM node:24-slim
WORKDIR /opt/risk
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --omit=dev --no-audit --no-fund && mkdir /state /policy && chown node:node /state /policy
COPY *.mjs ./
USER node
CMD ["node","worker.mjs"]
