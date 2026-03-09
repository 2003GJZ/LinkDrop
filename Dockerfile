FROM node:20-alpine

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY . .

ENV NODE_ENV=production
ENV PORT=8081

EXPOSE 8081

# The app reads port from argv[2], so pass PORT into startup command.
CMD ["sh", "-c", "node index.js ${PORT:-8081}"]
