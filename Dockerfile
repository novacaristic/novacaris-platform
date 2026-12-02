FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
# Amazon RDS CA bundle so PostgreSQL TLS is verified (NOVA_DATABASE_SSL_CA_FILE).
ADD --chmod=644 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /app/certs/rds-global-bundle.pem
COPY . .
RUN rm -f novacaris-platform-main-FIXED.zip
ENV NODE_ENV=production
USER node
EXPOSE 8080
CMD ["npm","run","start:runtime"]
