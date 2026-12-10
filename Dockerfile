# Stage 1: compile TypeScript
FROM node:26-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY backend/package.json backend/
COPY frontend/package.json frontend/
COPY frontend/packages/design-tokens/package.json frontend/packages/design-tokens/
RUN npm ci -w backend --include-workspace-root=false
COPY backend/tsconfig.json backend/
COPY backend/src backend/src
RUN npm run build -w backend

# Stage 2: small runtime image
FROM node:26-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY backend/package.json backend/
COPY frontend/package.json frontend/
COPY frontend/packages/design-tokens/package.json frontend/packages/design-tokens/
RUN npm ci -w backend --include-workspace-root=false --omit=dev && npm cache clean --force
COPY --from=build /app/backend/dist backend/dist
WORKDIR /app/backend
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s \
  CMD node -e "fetch('http://localhost:'+(process.env.PORT||3000)+'/api/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/index.js"]