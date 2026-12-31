FROM node:22-bookworm-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY backend ./backend
COPY frontend ./frontend

RUN mkdir -p backend/uploads backend/.tessdata-cache \
  && node -e "const T=require('tesseract.js'); (async()=>{const w=await T.createWorker('eng',1,{cachePath:'/app/backend/.tessdata-cache',logger:()=>{}}); await w.terminate(); console.log('Pre-warmed Tesseract eng.traineddata');})().catch(e=>console.warn('Tessdata pre-warm skipped:',e.message));"

ENV NODE_ENV=production
ENV PORT=5000

EXPOSE 5000

HEALTHCHECK --interval=60s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 5000) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "--max-old-space-size=256", "backend/server.js"]
