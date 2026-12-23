FROM node:24-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY public ./public
COPY scripts/setup-voice.js ./scripts/setup-voice.js
RUN mkdir /app/data
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 DB_PATH=/app/data/krikbuzz.sqlite
EXPOSE 3000
CMD ["node", "src/server.js"]
