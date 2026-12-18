# One image for both processes: docker-compose.yml picks the command.
FROM node:22-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY src ./src
COPY web ./web
USER node
EXPOSE 3000
CMD ["node", "src/api/server.ts"]
