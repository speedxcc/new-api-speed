FROM node:24-slim
WORKDIR /opt/risk
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --omit=dev --no-audit --no-fund && mkdir /state && chown node:node /state
COPY *.mjs ./
USER node
CMD ["node","worker.mjs"]
