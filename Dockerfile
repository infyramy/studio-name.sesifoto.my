# Stage 1: Build the Vue application
FROM node:24-alpine AS builder

# Set working directory
WORKDIR /app

# Enable pnpm matching packageManager
RUN corepack enable && corepack prepare pnpm@12.18.0 --activate

# Copy package files
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

# Install dependencies
RUN pnpm install --frozen-lockfile

# Copy source code
COPY . .

# Build the application (skip type checking for faster builds)
RUN pnpm run build:skip-check

# Stage 2: Serve with Nginx
FROM nginx:alpine

# Copy built assets from builder stage
COPY --from=builder /app/dist /usr/share/nginx/html

# Copy custom nginx configuration for SPA routing
RUN echo 'server { \
    listen 80; \
    server_name _; \
    root /usr/share/nginx/html; \
    index index.html; \
    \
    # Enable gzip compression \
    gzip on; \
    gzip_vary on; \
    gzip_min_length 1024; \
    gzip_types text/plain text/css text/xml text/javascript application/javascript application/xml+rss application/json; \
    \
    # Prevent caching of index.html to ensure version checking works \
    location = /index.html { \
        add_header Cache-Control "no-cache, no-store, must-revalidate"; \
        add_header Pragma "no-cache"; \
        add_header Expires "0"; \
    } \
    \
    # Build ID polled by open tabs, plus service worker files, must always be fresh \
    location ~ ^/(version\.json|sw\.js|registerSW\.js|manifest\.webmanifest)$ { \
        add_header Cache-Control "no-cache, no-store, must-revalidate"; \
        try_files $uri =404; \
    } \
    \
    # Cache static assets (Vite adds hashes to filenames, so safe to cache) \
    location ~* \.(jpg|jpeg|png|gif|ico|css|js|svg|webp)$ { \
        expires 1y; \
        add_header Cache-Control "public, immutable"; \
    } \
    \
    # SPA fallback - serve index.html for all routes \
    location / { \
        try_files $uri $uri/ /index.html; \
    } \
    \
    # Health check endpoint \
    location /health { \
        access_log off; \
        return 200 "healthy\n"; \
        add_header Content-Type text/plain; \
    } \
}' > /etc/nginx/conf.d/default.conf

# Expose port 80
EXPOSE 80

# Start nginx
CMD ["nginx", "-g", "daemon off;"]

