<div align="center">

<h1>sensorium</h1>

<p><strong>Observability for agents: OpenTelemetry in, MCP out.</strong></p>

[![CI](https://img.shields.io/github/actions/workflow/status/zyx-tw/sensorium/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/zyx-tw/sensorium/actions)
[![Image](https://img.shields.io/badge/ghcr.io-zyx--tw%2Fsensorium-111111?style=flat-square&logo=docker&logoColor=white)](https://github.com/zyx-tw/sensorium/pkgs/container/sensorium)
[![Live](https://img.shields.io/badge/live-sensorium.zyx.tw-000000?style=flat-square)](https://sensorium.zyx.tw)
[![License](https://img.shields.io/github/license/zyx-tw/sensorium?style=flat-square)](LICENSE)

**English** | [繁體中文](README.zh-TW.md) | [简体中文](README.zh-CN.md)

</div>

```console
$ error_summary { "project": "reel", "windowMinutes": 1440 }
{"project": "reel", "windowMinutes": 1440, "errorLogCount": 1, "errorSpanCount": 0, "topMessages": [{"body": "round failed", "count": 1}]}
```

Your services already speak OpenTelemetry, but the reader of their logs at 3 am is now often an agent, not a person with a dashboard. sensorium keeps the logs, traces and metrics of many services in one store (Postgres, or ClickHouse for volume) and gives them to agents over MCP. "What broke?" becomes one tool call.

## Features

- **Ingests OpenTelemetry**: OTLP over HTTP, as JSON or protobuf, at `/v1/logs`, `/v1/traces` and `/v1/metrics`.
- **Keeps projects apart**: each project has its own ingest token, and the token decides where its records land.
- **Answers agents**: 8 read-only MCP tools at `/mcp`.
- **Expires data by itself**: raw metrics after 14 days, 5-minute metric rollups after 90, and spans and logs after 30, by default.

## Quick start

```sh
curl -fsSLO https://raw.githubusercontent.com/zyx-tw/sensorium/main/compose.yaml
curl -fsSL -o .env https://raw.githubusercontent.com/zyx-tw/sensorium/main/.env.example
# set POSTGRES_PASSWORD and SENSORIUM_MCP_TOKEN in .env, for example with `openssl rand -hex 32`
docker compose up -d
```

This starts Postgres and applies the schema. It also runs the receiver on port 8787, the MCP endpoint on port 8788 and a retention sweep every hour, all from `ghcr.io/zyx-tw/sensorium`.

> [!IMPORTANT]
> Both ports listen on 127.0.0.1, and tokens travel in the Authorization header. Put a reverse proxy with TLS in front before anything outside the machine talks to sensorium.

With one host for both endpoints, the proxy sends `/mcp` (and, with OAuth, `/.well-known/oauth-protected-resource`) to port 8788 and everything else to port 8787. In Caddy:

```caddyfile
sensorium.example.com {
	handle /mcp* /.well-known/oauth-protected-resource* {
		reverse_proxy 127.0.0.1:8788
	}
	handle {
		reverse_proxy 127.0.0.1:8787
	}
}
```

Without Docker, [deploy/](deploy/) has systemd units for a checkout with Bun and a local Postgres.

## Usage

1. Register a project. sensorium prints the token once. A second run for the same name rotates it.

   ```sh
   docker compose run --rm ingest register-project my-service
   ```

2. Point the service's OpenTelemetry exporter at sensorium:

   ```sh
   OTEL_EXPORTER_OTLP_ENDPOINT=https://sensorium.example.com
   OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
   OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20<ingest token>
   ```

   sensorium takes OTLP/HTTP, plain or gzip, but not gRPC. For an exporter that sends only gRPC, put an OpenTelemetry Collector in front, as in [collector/](collector/).

3. Connect an agent:

   ```sh
   claude mcp add --transport http sensorium https://sensorium.example.com/mcp \
     --header "Authorization: Bearer <SENSORIUM_MCP_TOKEN>"
   ```

4. Ask it what broke. `error_summary` and `top_sources` are the usual first calls.

| Tool | Returns |
|------|---------|
| `list_projects` | the projects and their last activity |
| `query_logs`, `query_traces`, `list_traces` | logs, spans and whole traces, with filters |
| `error_summary` | error log and error span counts, with the top messages and when each was first and last seen |
| `service_health` | requests, errors and exact p50, p95, p99 latency per service and route |
| `top_sources` | the busiest clients, countries and routes |
| `query_metrics` | metric points by name, or buckets per series with `step` |
| `search` | a text search across logs and spans |
| `agent_usage` | tokens, calls, errors and latency per model and tool, from `gen_ai.*` spans |
| `storage_stats` | database size, partitions, and projects that went silent or were refused |

Every tool is read-only and returns structured content. The server's database session is read-only too.

`GET /ready` on ingest and MCP answers 200 only while the database responds. `GET /health` only says the process is up.

## Configuration

Set these in `.env`. [.env.example](.env.example) documents each one.

| Key | Sets | Default |
|-----|------|---------|
| `POSTGRES_PASSWORD` | the bundled Postgres password | required |
| `SENSORIUM_MCP_TOKEN` | a static bearer token that agents send to `/mcp` | this or the OIDC issuer |
| `SENSORIUM_MCP_OIDC_ISSUER`, `SENSORIUM_MCP_RESOURCE`, `SENSORIUM_MCP_OIDC_CLIENT_IDS`, `SENSORIUM_MCP_OIDC_ROLE` | accept OAuth access tokens from this issuer for this `/mcp` URL, from these clients, only with this realm role (required; `*` for any realm user); serves the protected resource metadata | unset |
| `SENSORIUM_MCP_OAUTH_SECRET` | with the OIDC issuer: serve this server's own OAuth authorization server at `/oauth/*` in front of the issuer, so MCP clients sign in with a client ID metadata document or dynamic registration; the protected resource metadata then names this server. At least 32 characters. The issuer's client must allow `<origin>/oauth/callback` | unset |
| `SENSORIUM_MCP_OAUTH_TRUSTED_REDIRECTS` | comma-separated redirects of the preset client (the first of `SENSORIUM_MCP_OIDC_CLIENT_IDS`) that skip the consent page | unset |
| `SENSORIUM_VERSION` | the image tag that compose runs | `latest` |
| `SENSORIUM_BIND` | the address of the two ports | `127.0.0.1` |
| `SENSORIUM_INGEST_PORT`, `SENSORIUM_MCP_PORT` | the published ports | `8787`, `8788` |
| `SENSORIUM_RETENTION_METRIC_DAYS` | days of raw metric points to keep | `14` |
| `SENSORIUM_RETENTION_ROLLUP_DAYS` | days of 5-minute metric rollups to keep | `90` |
| `SENSORIUM_RETENTION_SPAN_DAYS`, `SENSORIUM_RETENTION_LOG_DAYS` | days of spans and logs to keep | `30` |
| `SENSORIUM_RETENTION_AHEAD_DAYS` | days of partitions to create ahead | `7` |
| `COMPOSE_PROFILES=clickhouse`, `CLICKHOUSE_PASSWORD`, `CLICKHOUSE_URL` | run ClickHouse and connect to it | unset |
| `SENSORIUM_WRITE` | where metrics, spans and logs go: `postgres`, `both` or `clickhouse` | `postgres` |
| `SENSORIUM_READ` | where the MCP tools read them: `postgres` or `clickhouse` | `postgres` |
| `SENSORIUM_CLICKHOUSE_MEMORY` | the ClickHouse container's memory cap | `1g` |
| `SENSORIUM_FRONT_PORT` | the public ingest port with the `front` profile (see [Deploy without a gap](#deploy-without-a-gap)) | `8787` |
| `DATABASE_URL`, `PORT`, `MCP_PORT` | a run from source only | |

Size the metric window against real traffic. In Postgres each point takes about 90 bytes on disk; in ClickHouse a few bytes. Each distinct series is stored once.

## Storage

Postgres always holds projects, token hashes and the metric series. Metrics, spans and logs live in Postgres by default, or in ClickHouse, a column store that keeps the same data in a fraction of the space. Every MCP tool answers the same from either; `packages/db/test/contract.test.ts` checks it.

ClickHouse runs in the same Compose file, capped at `SENSORIUM_CLICKHOUSE_MEMORY` with small caches; 1 GB holds a day of 77 million samples and its queries. Each table expires whole days by TTL, from the same `SENSORIUM_RETENTION_*` settings. Raw samples and 5-minute rollups keep their own windows. A new instance can start on ClickHouse: set the 3 `CLICKHOUSE` keys, `SENSORIUM_WRITE=clickhouse` and `SENSORIUM_READ=clickhouse`.

### Move to ClickHouse

An instance with history moves without a gap. Postgres stays the source of truth until the last step.

1. Set `COMPOSE_PROFILES`, `CLICKHOUSE_PASSWORD`, `CLICKHOUSE_URL` and `SENSORIUM_WRITE=both`, then run `docker compose up -d`. Note the time: new rows now go to both stores.
2. Copy the history: `docker compose run --rm migrate backfill --before <that time> --rollups`. A run can be repeated.
3. Compare: `docker compose run --rm migrate compare --days 8` prints rows per day and signal in both stores, and exits 2 on any difference. When ingest logged a failed ClickHouse write, copy that window again with `backfill --from <start> --before <end>`; only rows inside it are replaced.
4. Set `SENSORIUM_READ=clickhouse` and run `docker compose up -d`.
5. Once nothing reads the Postgres telemetry tables directly, set `SENSORIUM_WRITE=clickhouse`.

To go back before step 5, set `SENSORIUM_READ=postgres`: Postgres has every row. After step 5, Postgres misses what arrived since. The old tables stay until you drop them, and retention keeps expiring their days. Back up ClickHouse with `BACKUP DATABASE sensorium TO File('/var/lib/clickhouse/backups/<name>')` from `clickhouse-client`.

### Deploy without a gap

While Compose replaces the ingest container, nothing listens on its port for a few seconds. An OpenTelemetry exporter sends again; a producer that never retries, such as Proxmox, loses those samples. The `front` profile closes the gap: a small Caddy holds the public port and passes exports on.

1. In `.env`, add `front` to `COMPOSE_PROFILES` and set `SENSORIUM_INGEST_PORT=0`, so ingest leaves port 8787 to the front.
2. Run `docker compose up -d`. This one time the port moves, with a short gap.
3. From then on, change `SENSORIUM_VERSION`, run `docker compose pull`, then `sh deploy/rollout.sh` in the stack's directory. It starts the new ingest, waits until it is healthy and only then stops the old one.

A plain `docker compose up -d` still works: exports wait in the front for up to 20 seconds.

## How it works

```mermaid
flowchart LR
    producer["producer"] -->|"OTLP/HTTP\n+ project token"| ingest
    collector["OTel Collector\n(optional)"] -->|"OTLP/HTTP\n+ project token"| ingest
    producer -.->|"or through"| collector

    subgraph sensorium
        ingest["apps/ingest\n(OTLP/HTTP receiver)"] --> pg[("Postgres\nprojects, metric series\n(+ telemetry by default)")]
        ingest --> ch[("ClickHouse (optional)\nlogs, spans, metric samples, rollups")]
        mcp["apps/mcp\n(read-only MCP)"] --> pg
        mcp --> ch
    end

    agent["agent"] -->|"MCP token"| mcp
```

- Registration binds each ingest token to one project. sensorium records the `service.namespace` that a producer claims, but never uses it for scoping. The token alone decides the project.
- The MCP endpoint has one shared token for trusted readers, and reads cross projects.
- `metric_samples`, `metric_rollups`, `spans` and `logs` have one partition per UTC day in both stores, so expiry drops whole days and frees the space at once.
- A metric series (name, kind, attributes, resource) is stored once in `metric_series`; each point is `(series_id, ts, value)`. `metric_points` is a view that joins them back.
- The retention sweep runs every hour. In Postgres it folds finished 5-minute buckets into `metric_rollups` first, and never drops raw points that are not rolled up. In ClickHouse a materialized view fills the rollups as samples arrive, and TTL expires each table.

## Limits

- Ingest accepts OTLP/HTTP with `application/json` or `application/x-protobuf`, plain or `Content-Encoding: gzip`. Other types get a 415.
- A database error answers 503 with `Retry-After`, and more than `SENSORIUM_INGEST_MAX_IN_FLIGHT` (32) exports at once answer 429, so exporters retry. Only a body that can never be stored answers 400.
- Histogram, exponential histogram and summary points store their `sum` under the metric name, plus `<name>.count` (and `.min`, `.max`, `.quantile` when sent). Buckets are stored as `<name>.bucket`, a cumulative count per `le` bound ending at `+Inf`.
- A log's severity is the short name of its `severityNumber` (`ERROR`, `WARN`, ...) when set, else its `severityText`. A missing timestamp falls back to the observed time, then the receive time.
- A body is capped at `SENSORIUM_INGEST_MAX_BODY_BYTES` (64 MiB), also after gzip decompression; larger bodies get a 413.
- `search` uses `ILIKE`, not full-text search.
- `top_sources` reads its fields from the jsonb attributes, with no dedicated columns or indexes yet.
- sensorium sets `http_status_code` on inbound spans only, so the status of a callee never changes `error_summary` or `top_sources`.

## For AI agents

Facts for coding agents and LLM tools. The rules for changing the code are in [AGENTS.md](AGENTS.md).

- **Summary**: OTLP/HTTP receiver and read-only MCP server on Postgres, with optional ClickHouse for telemetry, with per-project ingest tokens and automatic retention.
- **Type**: service
- **Interfaces**: HTTP `POST /v1/logs`, `/v1/traces`, `/v1/metrics` (port 8787). MCP at `/mcp` (streamable HTTP, port 8788). CLI `bin/sensorium` (ingest, mcp, migrate, register-project, retention, backfill, compare).
- **Install**: `docker compose up -d` with `compose.yaml` and `.env` from this repo
- **Run**: `docker compose up -d`
- **Verify**: `docker compose run --rm ingest register-project test`, send one OTLP log, then call `query_logs` for `test`
- **Config**: `POSTGRES_PASSWORD`, `SENSORIUM_MCP_TOKEN`, `SENSORIUM_MCP_OIDC_*`, `SENSORIUM_MCP_OAUTH_*`, `SENSORIUM_MCP_RESOURCE`, `SENSORIUM_VERSION`, `SENSORIUM_BIND`, `SENSORIUM_INGEST_PORT`, `SENSORIUM_MCP_PORT`, `SENSORIUM_RETENTION_*`, `DATABASE_URL`
- **Secrets**: `SENSORIUM_MCP_TOKEN`, `SENSORIUM_MCP_OAUTH_SECRET` and the database password in `.env`. Registration prints each ingest token once.
- **Limits**: no gRPC, no per-project rate limits. Reads cross projects for every MCP token holder.

## Development

```sh
bun install
cp .env.example .env   # set DATABASE_URL and SENSORIUM_MCP_TOKEN
bun run db:migrate
bun run --filter @sensorium/ingest dev    # :8787
bun run --filter @sensorium/mcp dev       # :8788
bun run typecheck && bun run lint && bun run test
```

You need Bun 1.3 and a Postgres at `DATABASE_URL`; with a ClickHouse at `CLICKHOUSE_URL` the tests also run every tool on it. CI builds the image and runs [scripts/smoke.sh](scripts/smoke.sh) against a real `docker compose up`. The script registers a project, sends a log over OTLP and reads it back over MCP. Each push to main publishes `:sha-<commit>`, and a `v*` tag publishes the SemVer tags and `latest`.

## License

[MIT](LICENSE)
