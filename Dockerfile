FROM node:22-slim
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY index.js ./
ENV PORT=7860
EXPOSE 7860
CMD ["node","index.js"]
