FROM mcr.microsoft.com/playwright:v1.56.0-noble
WORKDIR /test
RUN npm install --ignore-scripts --no-audit --no-fund playwright@1.56.0
COPY browser.cjs ./
CMD ["node", "browser.cjs"]
