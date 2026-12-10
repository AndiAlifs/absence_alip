# Stage 1: Build Angular production bundle
FROM node:20-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .

RUN npm run build -- --configuration production

# Stage 2: Serve static bundle with unprivileged Nginx
FROM nginxinc/nginx-unprivileged:1.27-alpine

COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/dist/field-attendance-system /usr/share/nginx/html

EXPOSE 8080

CMD ["nginx", "-g", "daemon off;"]
