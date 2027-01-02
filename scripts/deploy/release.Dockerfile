FROM python:3.13.18-slim-trixie@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
RUN apt-get update && apt-get install -y --no-install-recommends libatomic1 openssl ca-certificates openssh-client \
    && rm -rf /var/lib/apt/lists/* \
    && ln -s /usr/local/bin/python3 /usr/bin/python3
WORKDIR /app
COPY app/ ./
ENV PATH="/app/.runtime:${PATH}" PYTHONPATH=/app/.python PYTHONDONTWRITEBYTECODE=1
RUN .runtime/node .runtime/npm/bin/npm-cli.js ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && DATABASE_URL=postgresql://build:build@127.0.0.1:5432/build \
       .runtime/node node_modules/@prisma/prisma7/build/prisma7.js generate \
    && chown -R 33:33 /app/.next
USER 33:33
CMD ["/app/.runtime/node", "server.js"]
