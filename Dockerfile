# One container: API + built React app + extension detector + headless Chromium (Hugging Face Spaces, or any Docker host).
# The Playwright image ships Chromium and its system libraries; its tag must match backend's locked playwright version.
FROM mcr.microsoft.com/playwright:v1.65.1-noble

WORKDIR /app

# Dependencies first so code changes don't reinstall them
COPY frontend/package.json frontend/package-lock.json frontend/
COPY backend/package.json backend/package-lock.json backend/
COPY extension/package.json extension/package-lock.json extension/
RUN npm ci --prefix frontend && npm ci --prefix backend && npm ci --prefix extension

COPY . .
RUN npm run build --prefix frontend && npm run build --prefix backend && npm run build --prefix extension \
 && mkdir -p backend/data && chown 1000:1000 backend/data

# Spaces run the container as uid 1000 and route traffic to port 7860
ENV NODE_ENV=production PORT=7860 PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
EXPOSE 7860
USER 1000
CMD ["node", "backend/dist/index.js"]
