FROM node:24-alpine
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=optional --no-audit --no-fund
COPY server.js ./
COPY public ./public
ENV NODE_ENV=production PORT=3000 DATA_DIR=/app/data UPLOAD_DIR=/app/uploads
VOLUME ["/app/data", "/app/uploads"]
EXPOSE 3000
CMD ["node", "server.js"]
