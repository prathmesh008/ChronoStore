FROM node:20-alpine

WORKDIR /app

COPY package*.json ./
RUN npm ci --only=production

COPY src/ ./src/
COPY benchmark.js ./

# Create data directory
RUN mkdir -p /app/data

ENV PORT=3000
ENV DATA_DIR=/app/data
ENV WAL_FLUSH_THRESHOLD=10000
ENV DOWNSAMPLE_INTERVAL_MS=300000

EXPOSE 3000

CMD ["node", "src/server.js"]
