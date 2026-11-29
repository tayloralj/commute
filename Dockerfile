FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production PORT=3000
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY public ./public
COPY config ./config
EXPOSE 3000
CMD ["npx", "tsx", "src/server.ts"]
