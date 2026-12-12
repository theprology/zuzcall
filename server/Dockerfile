FROM node:24-alpine
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY --chown=node:node server.mjs live-speech.mjs drafting.mjs ./
USER node
EXPOSE 8787
CMD ["node", "server.mjs"]
