FROM node:20-alpine

WORKDIR /app

COPY package.json ./
COPY server.js reset-owner.js ./
COPY public ./public

# 数据目录可挂载持久卷，避免容器重建后丢数据
ENV PORT=3000 \
    DATA_DIR=/data

RUN mkdir -p /data
VOLUME ["/data"]

EXPOSE 3000
CMD ["node", "server.js"]
