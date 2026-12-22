# Plan 76: built from this folder alone (context ./backend), with its own lockfile. No frontend file is in the context.

# Stage 1: all dependencies (dev included, for tsc)
FROM node:26-slim AS deps
# We are step-up working Directory in /app
WORKDIR /app
# Through host machine copy both the file in container
COPY package.json package-lock.json ./
# Install the exact version of lockfile
RUN npm ci 

# Stage 2: compile TypeScript --> Build

# we are taking base as deps insted of downliading new image
FROM deps AS build
# This copy tsconfig file
COPY tsconfig.json ./
# this part copy the main source code of Typescipt in container
COPY src ./src
# this execute the build define inside the package.json
RUN npm run build

# Stage 3: small runtime image, production dependencies only --> Production Runtime

# We are srting the fresxh node.js image to avoid 
#inc(TS complier, Development dependencies, Build tools,
#Unnecessary source files)
FROM node:26-slim
# Setting up Env variable inside the container
ENV NODE_ENV=production
# Setting up working dir in /app in run time container
WORKDIR /app

COPY package.json package-lock.json ./

# opr 1: RUN npm ci --omit=dev install the production depes
# opr 2: npm cache clean --force - it remove the downloaded cache package of npm 
# Plan 81: the app never runs npm, and npm's own bundled packages carry known vulnerabilities.
RUN npm ci --omit=dev && npm cache clean --force \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

# Plan 79: FFmpeg converts uploaded voice recordings to 16 kHz mono WAV before speech-to-text.
# Runtime stage only; no recommended extras.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg \
  && rm -rf /var/lib/apt/lists/*

# we are copying the file from build stage 2 and src to destination
COPY --from=build /app/dist ./dist

# config/env.ts resolves DATABASE_CA_CERT_PATH from /app, so the certificate is mounted read-only at /app/certs at run time.
USER node
# it is configure to run om port 3000
EXPOSE 3000
# it check our backend is running properly or not
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s \
  CMD node -e "fetch('http://localhost:'+(process.env.PORT||3000)+'/api/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# This say docker which cmd is going to be executed while before container runs
CMD ["node", "dist/index.js"]
