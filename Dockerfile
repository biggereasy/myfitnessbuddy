FROM node:24-alpine
WORKDIR /app
COPY package.json server.js storage.js ./
RUN mkdir -p /data && chown -R node:node /app /data
USER node
ENV NODE_ENV=production
EXPOSE 8080
CMD ["npm", "start"]
