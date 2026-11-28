FROM node:22-alpine

WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY server.mjs cluster.mjs ./
COPY lib ./lib
COPY agents ./agents
COPY ui ./ui
COPY system.md ./

EXPOSE 3000
STOPSIGNAL SIGTERM

USER node

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "cluster.mjs"]
