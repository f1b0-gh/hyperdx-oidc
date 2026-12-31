FROM mcr.microsoft.com/playwright:v1.56.0-noble@sha256:35246d87a7c88ea9b771c65d33171b2611b02a8253b4b12ce6f94376c55f99f2
WORKDIR /test
RUN npm install --ignore-scripts --no-audit --no-fund playwright@1.56.0
COPY browser.cjs ./
CMD ["node", "browser.cjs"]
