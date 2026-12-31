FROM node:22-alpine AS build

WORKDIR /app

COPY package*.json ./
RUN npm install --no-audit --no-fund

COPY . .

ARG VITE_API_URL=http://localhost:3001
ARG VITE_BROKER_URL=ws://localhost:9001
ENV VITE_API_URL=$VITE_API_URL
ENV VITE_BROKER_URL=$VITE_BROKER_URL

RUN npm run build

FROM nginx:alpine
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
