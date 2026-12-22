#!/usr/bin/env bash
# The image as deployed: the stack from .env.example, then scripts/smoke.sh.
# ci runs it with the image loaded as ghcr.io/zyx-tw/sensorium:ci.
set -euo pipefail
trap 'docker compose logs' EXIT
sed -e 's/^SENSORIUM_VERSION=.*/SENSORIUM_VERSION=ci/' \
    -e 's/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=ci-postgres/' \
    -e 's/^SENSORIUM_MCP_TOKEN=.*/SENSORIUM_MCP_TOKEN=ci-mcp-token/' \
    .env.example > .env
docker compose up -d
MCP_TOKEN=ci-mcp-token sh scripts/smoke.sh

# The same image with metrics, spans and logs in ClickHouse.
docker compose down -v
sed -i -e 's/^COMPOSE_PROFILES=.*/COMPOSE_PROFILES=clickhouse/' \
    -e 's/^CLICKHOUSE_PASSWORD=.*/CLICKHOUSE_PASSWORD=ci-clickhouse/' \
    -e 's|^CLICKHOUSE_URL=.*|CLICKHOUSE_URL=http://sensorium:ci-clickhouse@clickhouse:8123/sensorium|' \
    -e 's/^SENSORIUM_WRITE=.*/SENSORIUM_WRITE=clickhouse/' \
    -e 's/^SENSORIUM_READ=.*/SENSORIUM_READ=clickhouse/' .env
docker compose up -d
MCP_TOKEN=ci-mcp-token sh scripts/smoke.sh
docker compose exec -T clickhouse clickhouse-client --user sensorium --password ci-clickhouse -d sensorium \
  -q "select count() from logs" | grep -qv '^0$' || { echo "smoke: no log reached ClickHouse" >&2; exit 1; }

# Behind the front, 2 deploys lose nothing from a producer that never retries.
sed -i -e 's/^COMPOSE_PROFILES=.*/COMPOSE_PROFILES=clickhouse,front/' -e 's/^SENSORIUM_INGEST_PORT=.*/SENSORIUM_INGEST_PORT=0/' .env
docker compose up -d --wait ingest mcp retention
docker compose up -d front
token=$(docker compose run --rm -T ingest register-project restart | sed -n 's/.*: \(sk_[0-9a-f]*\)$/\1/p')
TOKEN=$token ONESHOT=1 VERSIONS=ci python3 scripts/restart-test.py 2
