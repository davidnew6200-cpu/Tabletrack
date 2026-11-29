# TableTrack server image for hosting providers that run containers (Render, Railway, Fly.io, a VPS).
# The database lives on a persistent volume mounted at /data; without one, every restart starts empty.
FROM node:24-slim
WORKDIR /app
COPY . .
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    TABLETRACK_DB=/data/tabletrack.db \
    TABLETRACK_AUTO_SETUP=1 \
    TRUST_PROXY=1
RUN mkdir -p /data
EXPOSE 8080
CMD ["node", "server/index.js"]
