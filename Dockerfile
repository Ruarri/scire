# Scire — Node.js 22 + Postgres (managed by Render).
# Single-stage image; the web service talks to the managed
# Postgres via DATABASE_URL (wired by render.yaml).

FROM node:22-slim

# qpdf strips encryption flags from PDFs that pdf-lib
# refuses to read. Common pattern on Bates-stamped
# discovery productions — the /Encrypt dict is set with
# no password, and without qpdf those docs stall the
# ingest stage with "Expected instance of PDFDict".
RUN apt-get update \
    && apt-get install -y --no-install-recommends qpdf \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install prod deps only (tsx is listed under dependencies
# because the production "start" script runs .ts directly).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY . .

ENV NODE_ENV=production
ENV PORT=3000
# DATA_DIR is the PDF download cache root (see
# src/services/pdf.ts). Render mounts its persistent disk
# at /data via render.yaml; files here survive redeploys
# so the cache persists across restarts.
ENV DATA_DIR=/data

EXPOSE 3000

CMD ["npm", "start"]
