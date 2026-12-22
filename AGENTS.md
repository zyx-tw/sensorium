# sensorium

Bun and Turborepo workspace: `apps/ingest` (the OTLP/HTTP receiver), `apps/mcp` (the read-only MCP server), `packages/core` (the OTLP to row mapping) and `packages/db` (migrations and queries), shipped as one image. Read [README.md](README.md) first.

## Rules

- The ingest token alone decides the project. Never scope records by `service.namespace` or any other value a producer sends.
- The MCP server stays read-only. Do not add a tool that writes.
- Schema changes are new files in `packages/db/migrations` (Postgres) or `packages/db/clickhouse` (ClickHouse). Never edit an applied migration.
- Keep `metric_samples`, `metric_rollups`, `spans` and `logs` partitioned by UTC day in both stores, so retention drops whole days. `metric_points` is a read-only Postgres view (migration 0008): write metrics through the `Writer` in `packages/db/src/store.ts`.
- A read the MCP tools use exists on both stores (`queries.ts` and `clickhouse/read.ts`) and answers the same; `packages/db/test/contract.test.ts` holds them to it.
- `compose.yaml` is copied to the zyx instance on every deploy: a new service goes behind a profile, and a new setting defaults to the current behaviour.
- Tokens never appear in logs or tool output.
- Repository documents and code comments are English.

## Where to run things

In Loki's environment, the MacBook is for editing and git only. Run `bun install`, the tests, Postgres and `docker compose` on `ssh sandbox` in a login shell (`bash -lc`).

## Verify

```sh
bun install
bun run typecheck && bun run lint && bun run test
sh scripts/smoke.sh
```

`packages/db` runs its integration tests only when you set `DATABASE_URL`. The smoke script registers a project, sends a log and reads it back over MCP. After a change to how ingest stops or writes, run `scripts/restart-test.py` against a Compose stack with ClickHouse: it recreates ingest 10 times under load and fails on a lost, doubled or one-sided batch.

## Deploy

The production instances run from the published image with Docker Compose. After a release, pull the new tag, run `docker compose up -d`, then call `list_projects` to verify that the MCP endpoint answers.

## Deploy

A merge to main deploys the zyx instance itself: `release.yml` calls the shared `ship.yml` with `target: land`, and carrel-deployd on VM 117 (`compose`) runs `deploy/carrel-start.sh` against `/opt/sensorium-zyx`. It calls `deploy/rollout.sh`, which starts the new ingest before it stops the old one, so a migration must keep the previous version working. Wait for it with `golem-watch zyx-tw/sensorium <sha>`. The image is built once, in the pull request (`image.yml`); `deploy/smoke.sh` is its smoke test.
