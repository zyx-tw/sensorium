import { createHash } from "node:crypto";
import type { LogRow, MetricPointRow, SpanRow } from "@sensorium/core";
import type { Pool } from "pg";
import { PARTITIONED_TABLES, partitionColumn, partitionPrefix, retentionConfigFromEnv, utcDay, type PartitionedTable } from "./retention.js";

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Resolves an ingest bearer token to its bound project name, or null if invalid. Token decides project, not client claims. */
export async function getProjectByToken(pool: Pool, token: string): Promise<string | null> {
  const { rows } = await pool.query<{ name: string }>(
    "select name from projects where ingest_token_hash = $1",
    [hashToken(token)],
  );
  return rows[0]?.name ?? null;
}

export async function touchProjectLastSeen(pool: Pool, project: string): Promise<void> {
  await pool.query("update projects set last_seen_at = now() where name = $1", [project]);
}

/** Records the last export ingest refused for a project (status and a short reason, never the body). */
export async function recordProjectRejection(pool: Pool, project: string, status: number, reason: string): Promise<void> {
  await pool.query(
    "update projects set last_rejected_at = now(), last_rejected_status = $2, last_rejected_reason = left($3, 300) where name = $1",
    [project, status, reason],
  );
}

/** Registers (or rotates the token for) a project. Used by `bun run db:register-project`. */
export async function createProject(pool: Pool, name: string, token: string): Promise<void> {
  await pool.query(
    `insert into projects (name, ingest_token_hash) values ($1, $2)
     on conflict (name) do update set ingest_token_hash = excluded.ingest_token_hash`,
    [name, hashToken(token)],
  );
}

export interface ProjectSummary {
  name: string;
  createdAt: Date;
  /** Last ingest, written at most every 30 seconds per project. */
  lastSeenAt: Date | null;
}

/** Every project, without row counts: counting three telemetry tables cost a full scan of each per call. */
export async function listProjects(pool: Pool): Promise<ProjectSummary[]> {
  const { rows } = await pool.query<{ name: string; created_at: Date; last_seen_at: Date | null }>(
    "select name, created_at, last_seen_at from projects order by name",
  );
  return rows.map((p) => ({ name: p.name, createdAt: p.created_at, lastSeenAt: p.last_seen_at }));
}

export interface TableStorage {
  table: string;
  bytes: number;
  partitions: number;
  /** Oldest and newest day partition (YYYY-MM-DD), null when there is none. */
  oldestDay: string | null;
  newestDay: string | null;
  /** Days of partitions that exist ahead of today; 0 or less means ingest is about to land in the default partition. */
  daysAhead: number | null;
  /** Rows in <table>_default that retention should have moved (capped at 100000); above 0 means it has not run lately. Rows past aheadDays stay there and are not counted. */
  defaultRows: number;
}

export interface StorageStats {
  databaseBytes: number;
  tables: TableStorage[];
  /** Distinct metric series (planner estimate) and how far the 5-minute rollups are complete. */
  metrics: { series: number; rolledUntil: Date | null };
  /** Projects with no ingest in the last hour, oldest first. */
  silentProjects: { name: string; lastSeenAt: Date | null }[];
  /** Projects whose exports ingest refused in the last 24 hours (bad body, too large, wrong type), newest first. */
  rejectedProjects: { name: string; at: Date; status: number; reason: string | null }[];
}

/** Cheap catalog reads only: sizes and partition names, never a scan of the telemetry tables. */
export async function storageStats(pool: Pool): Promise<StorageStats> {
  const { rows: db } = await pool.query<{ bytes: string }>("select pg_database_size(current_database()) as bytes");
  const tables: TableStorage[] = [];
  const { rows: legacy } = await pool.query<{ ok: boolean }>("select to_regclass('metric_points_legacy') is not null as ok");
  const all: PartitionedTable[] = [...PARTITIONED_TABLES, ...(legacy[0]!.ok ? (["metric_points_legacy"] as const) : [])];
  // Retention moves default rows up to this point; a row further ahead (a skewed
  // clock) stays in default on purpose and is not counted.
  const horizon = utcDay(new Date(), retentionConfigFromEnv().aheadDays + 1).toISOString();
  for (const table of all) {
    const prefix = partitionPrefix(table);
    const { rows } = await pool.query<{ bytes: string | null; partitions: string; oldest: string | null; newest: string | null }>(
      `select sum(pg_total_relation_size(c.oid)) as bytes,
              count(*) filter (where c.relname ~ ('^' || $2 || '_[0-9]{8}$')) as partitions,
              min(substring(c.relname from '([0-9]{8})$')) as oldest,
              max(substring(c.relname from '([0-9]{8})$')) as newest
         from pg_inherits i
         join pg_class c on c.oid = i.inhrelid
        where i.inhparent = $1::regclass`,
      [table, prefix],
    );
    const r = rows[0]!;
    const day = (d: string | null) => (d ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : null);
    const newestDay = day(r.newest);
    const { rows: hasDefault } = await pool.query<{ ok: boolean }>(`select to_regclass($1) is not null as ok`, [`${prefix}_default`]);
    const { rows: def } = hasDefault[0]!.ok
      ? await pool.query<{ n: string }>(
          `select count(*) as n from (select 1 from ${prefix}_default where ${partitionColumn(table)} < $1 limit 100000) d`,
          [horizon],
        )
      : { rows: [{ n: "0" }] };
    tables.push({
      table,
      bytes: Number(r.bytes ?? 0),
      partitions: Number(r.partitions),
      oldestDay: day(r.oldest),
      newestDay,
      daysAhead: newestDay
        ? Math.round((Date.parse(`${newestDay}T00:00:00Z`) - Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`)) / 86_400_000)
        : null,
      defaultRows: Number(def[0]?.n ?? 0),
    });
  }
  const { rows: series } = await pool.query<{ n: string }>("select reltuples::bigint as n from pg_class where oid = 'metric_series'::regclass");
  const { rows: progress } = await pool.query<{ rolled_until: Date }>("select rolled_until from metric_rollup_progress");
  const projects = await projectHealth(pool);
  return {
    databaseBytes: Number(db[0]!.bytes),
    tables,
    metrics: {
      series: Math.max(0, Number(series[0]?.n ?? 0)),
      rolledUntil: progress[0]?.rolled_until ?? null,
    },
    ...projects,
  };
}

/** The projects that went silent in the last hour or had exports refused in the last day. */
export async function projectHealth(
  pool: Pool,
): Promise<Pick<StorageStats, "silentProjects" | "rejectedProjects">> {
  const { rows: silent } = await pool.query<{ name: string; last_seen_at: Date | null }>(
    `select name, last_seen_at from projects
      where last_seen_at is null or last_seen_at < now() - interval '1 hour'
      order by last_seen_at nulls first`,
  );
  const { rows: rejected } = await pool.query<{
    name: string;
    last_rejected_at: Date;
    last_rejected_status: number;
    last_rejected_reason: string | null;
  }>(
    `select name, last_rejected_at, last_rejected_status, last_rejected_reason from projects
      where last_rejected_at > now() - interval '24 hours'
      order by last_rejected_at desc`,
  );
  return {
    silentProjects: silent.map((p) => ({ name: p.name, lastSeenAt: p.last_seen_at })),
    rejectedProjects: rejected.map((p) => ({
      name: p.name,
      at: p.last_rejected_at,
      status: p.last_rejected_status,
      reason: p.last_rejected_reason,
    })),
  };
}

/** For readiness checks: true when the database answers. */
export async function databaseReady(pool: Pool): Promise<boolean> {
  try {
    await pool.query("select 1");
    return true;
  } catch {
    return false;
  }
}

// --- writes (ingest side) ---------------------------------------------

/** PostgreSQL accepts at most 65535 bind parameters per statement. */
export const MAX_BIND_PARAMETERS = 65535;

/**
 * Inserts rows as multi-row VALUES statements, chunked so no statement passes the bind
 * parameter limit. A batch that needs more than one statement runs in one transaction,
 * so a failed export leaves nothing behind and its retry cannot duplicate rows.
 */
async function insertChunked(
  pool: Pool,
  sql: (tuples: string) => string,
  columns: number,
  rows: unknown[][],
): Promise<void> {
  const perStatement = Math.floor(MAX_BIND_PARAMETERS / columns);
  const statements: { text: string; values: unknown[] }[] = [];
  for (let start = 0; start < rows.length; start += perStatement) {
    const chunk = rows.slice(start, start + perStatement);
    const tuples = chunk.map((_, i) => `(${Array.from({ length: columns }, (_, j) => `$${i * columns + j + 1}`).join(", ")})`);
    statements.push({ text: sql(tuples.join(", ")), values: chunk.flat() });
  }
  if (statements.length === 1) {
    await pool.query(statements[0]!.text, statements[0]!.values);
    return;
  }
  const client = await pool.connect();
  try {
    await client.query("begin");
    for (const statement of statements) await client.query(statement.text, statement.values);
    await client.query("commit");
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function insertLogs(pool: Pool, rows: LogRow[]): Promise<number> {
  if (rows.length === 0) return 0;
  const columns = ["project", "ts", "severity", "body", "trace_id", "span_id", "resource", "attributes"];
  await insertChunked(
    pool,
    (tuples) => `insert into logs (${columns.join(", ")}) values ${tuples}`,
    columns.length,
    rows.map((row) => [
      row.project,
      row.ts,
      row.severity,
      row.body,
      row.traceId,
      row.spanId,
      JSON.stringify(row.resource),
      JSON.stringify(row.attributes),
    ]),
  );
  return rows.length;
}

/**
 * Upserts on (project, trace_id, span_id, start_ts) so retried exports don't duplicate
 * rows. start_ts is in the key because spans are partitioned by it (migration 0006);
 * a retried export carries the same start time.
 */
export async function insertSpans(pool: Pool, rows: SpanRow[]): Promise<number> {
  if (rows.length === 0) return 0;
  const columns = [
    "project",
    "trace_id",
    "span_id",
    "parent_span_id",
    "name",
    "kind",
    "start_ts",
    "end_ts",
    "duration_ms",
    "status_code",
    "http_status_code",
    "resource",
    "attributes",
  ];
  // One statement cannot upsert the same key twice, so keep the last copy of each span.
  const unique = [
    ...new Map(rows.map((row) => [`${row.traceId}/${row.spanId}/${row.startTs.getTime()}`, row])).values(),
  ];
  await insertChunked(
    pool,
    (tuples) => `insert into spans (${columns.join(", ")}) values ${tuples}
     on conflict (project, trace_id, span_id, start_ts) do update set
       parent_span_id = excluded.parent_span_id,
       name = excluded.name,
       kind = excluded.kind,
       end_ts = excluded.end_ts,
       duration_ms = excluded.duration_ms,
       status_code = excluded.status_code,
       http_status_code = excluded.http_status_code,
       resource = excluded.resource,
       attributes = excluded.attributes`,
    columns.length,
    unique.map((row) => [
      row.project,
      row.traceId,
      row.spanId,
      row.parentSpanId,
      row.name,
      row.kind,
      row.startTs,
      row.endTs,
      row.durationMs,
      row.statusCode,
      row.httpStatusCode,
      JSON.stringify(row.resource),
      JSON.stringify(row.attributes),
    ]),
  );
  return rows.length;
}

// --- reads (mcp side) ---------------------------------------------------

interface LogDbRow {
  project: string;
  ts: Date;
  severity: string | null;
  body: string | null;
  trace_id: string | null;
  span_id: string | null;
  resource: Record<string, unknown> | null;
  attributes: Record<string, unknown> | null;
}

function rowToLogRow(row: LogDbRow): LogRow {
  return {
    project: row.project,
    ts: row.ts,
    severity: row.severity,
    body: row.body,
    traceId: row.trace_id,
    spanId: row.span_id,
    resource: row.resource ?? {},
    attributes: row.attributes ?? {},
  };
}

interface SpanDbRow {
  project: string;
  trace_id: string;
  span_id: string;
  parent_span_id: string | null;
  name: string;
  kind: SpanRow["kind"];
  start_ts: Date;
  end_ts: Date;
  duration_ms: number;
  status_code: string | null;
  http_status_code: number | null;
  resource: Record<string, unknown> | null;
  attributes: Record<string, unknown> | null;
}

function rowToSpanRow(row: SpanDbRow): SpanRow {
  return {
    project: row.project,
    traceId: row.trace_id,
    spanId: row.span_id,
    parentSpanId: row.parent_span_id,
    name: row.name,
    kind: row.kind,
    startTs: row.start_ts,
    endTs: row.end_ts,
    durationMs: row.duration_ms,
    statusCode: row.status_code,
    httpStatusCode: row.http_status_code,
    resource: row.resource ?? {},
    attributes: row.attributes ?? {},
  };
}

const LOG_COLUMNS = "project, ts, severity, body, trace_id, span_id, resource, attributes";
const SPAN_COLUMNS =
  "project, trace_id, span_id, parent_span_id, name, kind, start_ts, end_ts, duration_ms, status_code, http_status_code, resource, attributes";

/**
 * SQL mirror of `packages/core`'s `isOutboundSpan()` — spans that are this service
 * calling OUT (e.g. `fetch()` to Supabase), not inbound requests it served. Used to
 * keep the callee's status out of `errorSummary`/`topSources`/`listTraces`. Keep in
 * sync with `isOutboundSpan` if that predicate changes.
 */
const OUTBOUND_SPAN_SQL = `(
    attributes ? 'http.client.name'
    or coalesce(attributes ->> 'operation.name', '') ilike 'fetch%'
    or kind = 'client'
  )`;

/** SQL mirror of `isInboundSpan()` — the fallback half not covered by `OUTBOUND_SPAN_SQL`. */
const INBOUND_SPAN_SQL = `(
    kind = 'server'
    or attributes ->> 'http.route' is not null
    or attributes ->> 'url.path' is not null
    or attributes ->> 'http.target' is not null
    or attributes ->> 'vercel.matched_path' is not null
  )`;

/**
 * SQL: derive a request's route from `http.route` if the producer set it, else parse
 * it out of the span's `name`. Vercel/Next.js never sets `http.route` (it's always
 * null on that producer) — instead it names inbound request spans
 * `"<METHOD> <path>"` (e.g. `"GET /profile/[id]/page"`). `regexp_replace` strips a
 * leading HTTP-method token + space when present; when the name doesn't start with
 * one it's a no-op, so span names from other producers still fall through as the
 * route unchanged. `http.route` always wins when present — keeps non-Vercel
 * producers (which DO set it) behaving exactly as before.
 *
 * Only decides what STRING to read as the route — callers MUST still gate on
 * `not OUTBOUND_SPAN_SQL` themselves (this fires on any span, and an outbound
 * span's name is never a route).
 */
function routeFromSpanSql(alias: string): string {
  return `coalesce(
    ${alias}.attributes ->> 'http.route',
    regexp_replace(${alias}.name, '^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) ', '')
  )`;
}

export interface QueryLogsParams {
  project: string;
  since: Date;
  until?: Date;
  severity?: string;
  contains?: string;
  traceId?: string;
  /** Exact match against the `client.address` attribute (attacker-IP triage). */
  ip?: string;
  /** Exact match against the `http.route` attribute. */
  route?: string;
  limit?: number;
}

export async function queryLogs(pool: Pool, params: QueryLogsParams): Promise<LogRow[]> {
  const conditions = ["project = $1", "ts >= $2"];
  const values: unknown[] = [params.project, params.since];
  if (params.until) {
    values.push(params.until);
    conditions.push(`ts <= $${values.length}`);
  }
  if (params.severity) {
    values.push(params.severity);
    conditions.push(`upper(severity) = upper($${values.length})`);
  }
  if (params.contains) {
    values.push(`%${params.contains}%`);
    conditions.push(`body ilike $${values.length}`);
  }
  if (params.traceId) {
    values.push(params.traceId);
    conditions.push(`trace_id = $${values.length}`);
  }
  if (params.ip) {
    values.push(params.ip);
    conditions.push(`attributes ->> 'client.address' = $${values.length}`);
  }
  if (params.route) {
    values.push(params.route);
    conditions.push(`attributes ->> 'http.route' = $${values.length}`);
  }
  const limit = Math.min(params.limit ?? 100, 1000);
  values.push(limit);
  const { rows } = await pool.query<LogDbRow>(
    `select ${LOG_COLUMNS} from logs where ${conditions.join(" and ")} order by ts desc limit $${values.length}`,
    values,
  );
  return rows.map(rowToLogRow);
}

export async function queryTraceSpans(
  pool: Pool,
  params: { project: string; traceId: string },
): Promise<SpanRow[]> {
  const { rows } = await pool.query<SpanDbRow>(
    `select ${SPAN_COLUMNS} from spans where project = $1 and trace_id = $2 order by start_ts asc`,
    [params.project, params.traceId],
  );
  return rows.map(rowToSpanRow);
}

export interface ErrorSummary {
  project: string;
  windowMinutes: number;
  errorLogCount: number;
  errorSpanCount: number;
  /** The most repeated ERROR/FATAL log bodies, with when each first and last appeared in the window. */
  topMessages: Array<{ body: string; count: number; firstSeen: Date; lastSeen: Date }>;
}

export async function errorSummary(
  pool: Pool,
  params: { project: string; windowMinutes: number },
): Promise<ErrorSummary> {
  const since = new Date(Date.now() - params.windowMinutes * 60_000);
  const [logCountRes, spanCountRes, topRes] = await Promise.all([
    pool.query<{ count: string }>(
      "select count(*) from logs where project = $1 and ts >= $2 and upper(severity) in ('ERROR', 'FATAL')",
      [params.project, since],
    ),
    // Mirrors packages/core's isErrorSpan(): an explicit OTLP ERROR status counts,
    // and so does any HTTP 4xx/5xx (401/429/404s need to show up for attack
    // visibility, not just spans a producer bothered to mark ERROR). Outbound spans
    // (this service's own fetch/db calls) are excluded — a callee's failure isn't
    // this service's error.
    pool.query<{ count: string }>(
      `select count(*) from spans
       where project = $1 and start_ts >= $2
       and (status_code = 'error' or http_status_code >= 400)
       and not ${OUTBOUND_SPAN_SQL}`,
      [params.project, since],
    ),
    pool.query<{ body: string; count: string; first_seen: Date; last_seen: Date }>(
      `select body, count(*), min(ts) as first_seen, max(ts) as last_seen from logs
       where project = $1 and ts >= $2 and upper(severity) in ('ERROR', 'FATAL') and body is not null
       group by body order by count(*) desc limit 5`,
      [params.project, since],
    ),
  ]);
  return {
    project: params.project,
    windowMinutes: params.windowMinutes,
    errorLogCount: Number(logCountRes.rows[0]?.count ?? 0),
    errorSpanCount: Number(spanCountRes.rows[0]?.count ?? 0),
    topMessages: topRes.rows.map((r) => ({
      body: r.body,
      count: Number(r.count),
      firstSeen: r.first_seen,
      lastSeen: r.last_seen,
    })),
  };
}

export interface RouteHealth {
  /** The producer's service.name, null when it sent none. */
  service: string | null;
  /** http.route, else the span name without its HTTP method. */
  route: string;
  requests: number;
  /** Same rule as error_summary's errorSpanCount. */
  errors: number;
  /** Exact percentiles of the span duration, in milliseconds. */
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

export interface ServiceHealth {
  project: string;
  windowMinutes: number;
  /** Busiest routes first, up to the limit. */
  routes: RouteHealth[];
}

/** Request count, errors and exact latency percentiles per service and route, from inbound spans. */
export async function serviceHealth(
  pool: Pool,
  params: { project: string; windowMinutes: number; service?: string; limit?: number },
): Promise<ServiceHealth> {
  const since = new Date(Date.now() - params.windowMinutes * 60_000);
  const limit = Math.min(params.limit ?? 30, 1000);
  const { rows } = await pool.query<{
    service: string | null;
    route: string;
    requests: string;
    errors: string;
    p50: number;
    p95: number;
    p99: number;
    max: number;
  }>(
    `select resource ->> 'service.name' as service, ${routeFromSpanSql("spans")} as route,
            count(*) as requests,
            count(*) filter (where status_code = 'error' or http_status_code >= 400) as errors,
            percentile_cont(0.5) within group (order by duration_ms) as p50,
            percentile_cont(0.95) within group (order by duration_ms) as p95,
            percentile_cont(0.99) within group (order by duration_ms) as p99,
            max(duration_ms) as max
       from spans
      where project = $1 and start_ts >= $2
        and ($3::text is null or resource ->> 'service.name' = $3)
        and not ${OUTBOUND_SPAN_SQL}
        and ${INBOUND_SPAN_SQL}
      group by 1, 2
      order by requests desc, route asc
      limit $4`,
    [params.project, since, params.service ?? null, limit],
  );
  return {
    project: params.project,
    windowMinutes: params.windowMinutes,
    routes: rows.map((r) => ({
      service: r.service,
      route: r.route,
      requests: Number(r.requests),
      errors: Number(r.errors),
      p50Ms: r.p50,
      p95Ms: r.p95,
      p99Ms: r.p99,
      maxMs: r.max,
    })),
  };
}

export interface TopSourceRoute {
  route: string;
  count: number;
}

export interface TopSource {
  ip: string;
  country: string | null;
  city: string | null;
  region: string | null;
  requestCount: number;
  errorCount: number;
  topRoutes: TopSourceRoute[];
}

export interface CountrySummary {
  country: string;
  requestCount: number;
  errorCount: number;
}

export interface TopSourcesResult {
  project: string;
  windowMinutes: number;
  sources: TopSource[];
  byCountry: CountrySummary[];
}

/**
 * Attribution/triage view over spans UNION logs: who (client.address / geo.*) is
 * calling what (http.route), how often, and with how many errors. On Vercel, the
 * `client.address`/`geo.*` attribution can land on either signal — a 429/401 often
 * shows up as a log record while the app's own root span never carries it — so
 * this reads whichever side has it, per source IP.
 *
 * `requestCount`/geo/`byCountry` stay derived from that client.address-carrying
 * row directly (unchanged). `topRoutes`/`errorCount` are trace-level joins: on
 * Vercel, `client.address`/`geo.*` commonly land on a root layout render span
 * that never carries `http.route`, while the sibling request span in the SAME
 * trace_id carries the route/status. So for each ip we collect every trace_id it
 * touched (via a span), then pull route/status from any INBOUND span in those
 * traces — not just the row that happened to carry the ip. Route itself comes
 * from `routeFromSpanSql`: `http.route` when a producer sets it, else parsed off
 * the span's `name` (Vercel never sets `http.route`, but names inbound spans
 * `"<METHOD> <path>"`). Logs keep the direct (non-joined) reading since a log's
 * own ip+route already sit on the same row (logs have no span `name` to fall
 * back on, so they still require `http.route`).
 *
 * Error rule: for spans, same as `errorSummary()` (OTLP error status or HTTP >= 400,
 * excluding outbound spans — see `OUTBOUND_SPAN_SQL`) read from the promoted
 * `status_code`/`http_status_code` columns; for logs, `severity in ('ERROR',
 * 'FATAL')`. `ip`/`route`/`geo.*` stay in `attributes` (jsonb) for v1; no new columns.
 */
export async function topSources(
  pool: Pool,
  params: { project: string; windowMinutes: number; limit?: number },
): Promise<TopSourcesResult> {
  const since = new Date(Date.now() - params.windowMinutes * 60_000);
  const limit = Math.min(params.limit ?? 20, 1000);

  // Shared by both queries below: spans+logs normalized to the same shape, filtered
  // to rows that carry a `client.address`. Outbound spans are dropped outright — an
  // attacker's IP never shows up on this service's own fetch-to-Supabase spans, and
  // excluding them keeps the error math from `errorSummary()` consistent here.
  const combinedCte = `
    with combined as (
      select
        attributes ->> 'client.address' as ip,
        attributes ->> 'geo.country' as country,
        attributes ->> 'geo.city' as city,
        attributes ->> 'geo.region' as region,
        start_ts as ts,
        (status_code = 'error' or http_status_code >= 400) as is_error
      from spans
      where project = $1 and start_ts >= $2
        and attributes ->> 'client.address' is not null
        and not ${OUTBOUND_SPAN_SQL}
      union all
      select
        attributes ->> 'client.address' as ip,
        attributes ->> 'geo.country' as country,
        attributes ->> 'geo.city' as city,
        attributes ->> 'geo.region' as region,
        ts,
        (upper(severity) in ('ERROR', 'FATAL')) as is_error
      from logs
      where project = $1 and ts >= $2 and attributes ->> 'client.address' is not null
    )
  `;

  // Trace-level join, only needed for the topRoutes/errorCount query below.
  const routeJoinCte = `
    -- Every trace_id an ip's span was seen on (same filter as combined's spans
    -- branch — outbound spans never establish attribution).
    , ip_traces as (
      select distinct attributes ->> 'client.address' as ip, trace_id
      from spans
      where project = $1 and start_ts >= $2
        and attributes ->> 'client.address' is not null
        and not ${OUTBOUND_SPAN_SQL}
    )
    -- Any INBOUND span carrying a route, anywhere in one of those traces — this
    -- is what recovers the route when it lives on a sibling span, not the one
    -- that carried the ip. "spans" is unaliased so OUTBOUND_SPAN_SQL/INBOUND_SPAN_SQL's
    -- bare kind/attributes references stay unambiguous (ip_traces has neither).
    -- Route comes from routeFromSpanSql: http.route if the producer set it, else
    -- parsed off the span name (Vercel's shape — see that function's doc comment).
    -- not OUTBOUND_SPAN_SQL keeps this service's own fetch spans (whose names can
    -- also start with a method, e.g. "fetch GET https://...supabase.co/...") out —
    -- inbound-ness is decided by kind/route-attrs, never by the name string alone.
    , span_routes as (
      select ip_traces.ip,
        ${routeFromSpanSql("spans")} as route,
        (spans.status_code = 'error' or spans.http_status_code >= 400) as is_error
      from ip_traces
      join spans on spans.project = $1 and spans.trace_id = ip_traces.trace_id
      where spans.start_ts >= $2
        and not ${OUTBOUND_SPAN_SQL}
        and ${INBOUND_SPAN_SQL}
    )
    -- Log-side: ip + route already sit on the same log row (e.g. a 429/401 log)
    -- so no trace hop is needed here.
    , log_routes as (
      select attributes ->> 'client.address' as ip,
        attributes ->> 'http.route' as route,
        (upper(severity) in ('ERROR', 'FATAL')) as is_error
      from logs
      where project = $1 and ts >= $2
        and attributes ->> 'client.address' is not null
        and attributes ->> 'http.route' is not null
    )
    , route_hits as (
      select ip, route, is_error from span_routes
      union all
      select ip, route, is_error from log_routes
    )
  `;

  const [sourcesRes, countryRes] = await Promise.all([
    pool.query<{
      ip: string;
      total: string;
      errors: string;
      country: string | null;
      city: string | null;
      region: string | null;
      top_routes: TopSourceRoute[];
    }>(
      `${combinedCte}${routeJoinCte},
       agg as (
         select ip, count(*) as total
         from combined
         group by ip
       ),
       error_agg as (
         select ip, count(*) filter (where is_error) as errors
         from route_hits
         group by ip
       ),
       -- geo for an IP can drift (VPN/mobile carrier reassignment); take the most
       -- recent sighting's geo (span or log, whichever is newer), not an arbitrary one.
       latest_geo as (
         select distinct on (ip) ip, country, city, region
         from combined
         order by ip, ts desc
       ),
       ranked_routes as (
         select ip, route, count(*) as cnt,
           row_number() over (partition by ip order by count(*) desc, route asc) as rn
         from route_hits
         where route is not null
         group by ip, route
       ),
       routes as (
         select ip, route, cnt from ranked_routes where rn <= 5
       )
       select a.ip, a.total, coalesce(e.errors, 0) as errors, g.country, g.city, g.region,
         coalesce(
           json_agg(json_build_object('route', r.route, 'count', r.cnt) order by r.cnt desc, r.route asc)
             filter (where r.route is not null),
           '[]'
         ) as top_routes
       from agg a
       left join error_agg e on e.ip = a.ip
       left join latest_geo g on g.ip = a.ip
       left join routes r on r.ip = a.ip
       group by a.ip, a.total, e.errors, g.country, g.city, g.region
       order by a.total desc, a.ip asc
       limit $3`,
      [params.project, since, limit],
    ),
    pool.query<{ country: string; total: string; errors: string }>(
      `${combinedCte}
       select
         coalesce(country, 'unknown') as country,
         count(*) as total,
         count(*) filter (where is_error) as errors
       from combined
       group by coalesce(country, 'unknown')
       order by total desc, country asc`,
      [params.project, since],
    ),
  ]);

  return {
    project: params.project,
    windowMinutes: params.windowMinutes,
    sources: sourcesRes.rows.map((r) => ({
      ip: r.ip,
      country: r.country,
      city: r.city,
      region: r.region,
      requestCount: Number(r.total),
      errorCount: Number(r.errors),
      topRoutes: r.top_routes,
    })),
    byCountry: countryRes.rows.map((r) => ({
      country: r.country,
      requestCount: Number(r.total),
      errorCount: Number(r.errors),
    })),
  };
}

export interface RecentTrace {
  traceId: string;
  spanId: string;
  name: string;
  route: string | null;
  httpStatusCode: number | null;
  clientAddress: string | null;
  country: string | null;
  city: string | null;
  region: string | null;
  startTs: Date;
}

export interface ListTracesResult {
  project: string;
  windowMinutes: number;
  traces: RecentTrace[];
}

/**
 * Browsing entry point for when you don't have a traceId yet: one row per
 * trace_id (deduped), newest first. The representative row is the earliest
 * inbound request span in that trace (server-kind, or carrying route-ish
 * attributes — see `INBOUND_SPAN_SQL`/`isInboundSpan`) for its name/route/status.
 * `route` is `routeFromSpanSql`'s `http.route`-or-parsed-name (see `topSources`'
 * doc comment) so it's populated even for producers like Vercel that never set
 * `http.route`.
 * `clientAddress`/geo are backfilled from ANY span in the same trace — on
 * Vercel these commonly land on a sibling (often the root layout render) span
 * rather than the request span itself, so reading only the representative row
 * would leave them null even though the trace has them. Prefers the earliest
 * span that actually carries a `client.address`; a trace with none still lists,
 * with `clientAddress: null`. Excludes outbound spans (this service's own
 * fetch/db calls) from the representative pick, same as `errorSummary`/
 * `topSources`. Feed a `traceId` from here into `query_traces` for the full
 * span tree of one request.
 */
export async function listTraces(
  pool: Pool,
  params: { project: string; windowMinutes: number; limit?: number },
): Promise<ListTracesResult> {
  const since = new Date(Date.now() - params.windowMinutes * 60_000);
  const limit = Math.min(params.limit ?? 30, 1000);
  const { rows } = await pool.query<{
    trace_id: string;
    span_id: string;
    name: string;
    start_ts: Date;
    route: string | null;
    http_status_code: number | null;
    client_address: string | null;
    country: string | null;
    city: string | null;
    region: string | null;
  }>(
    `with in_window as (
       select trace_id, span_id, parent_span_id, name, start_ts, http_status_code,
         ${routeFromSpanSql("spans")} as route
       from spans
       where project = $1 and start_ts >= $2
         and not ${OUTBOUND_SPAN_SQL}
         and ${INBOUND_SPAN_SQL}
     ),
     -- One representative span per trace: the earliest inbound span in it. On a tie the root
     -- span wins, then the lowest span id, so every read picks the same one.
     representative as (
       select distinct on (trace_id) trace_id, span_id, name, start_ts, http_status_code, route
       from in_window
       order by trace_id, start_ts asc, (parent_span_id is null) desc, span_id
     ),
     top_traces as (
       select * from representative order by start_ts desc limit $3
     ),
     -- Backfill client.address/geo.* from any span in the same trace, preferring
     -- the earliest span that actually carries a client.address (falls back to
     -- null if none of the trace's spans do).
     attribution as (
       select distinct on (spans.trace_id)
         spans.trace_id,
         spans.attributes ->> 'client.address' as client_address,
         spans.attributes ->> 'geo.country' as country,
         spans.attributes ->> 'geo.city' as city,
         spans.attributes ->> 'geo.region' as region
       from top_traces
       join spans on spans.project = $1 and spans.trace_id = top_traces.trace_id
       order by spans.trace_id,
         (case when spans.attributes ->> 'client.address' is not null then 0 else 1 end),
         spans.start_ts asc
     )
     select
       top_traces.trace_id, top_traces.span_id, top_traces.name, top_traces.start_ts,
       top_traces.http_status_code, top_traces.route,
       attribution.client_address, attribution.country, attribution.city, attribution.region
     from top_traces
     left join attribution on attribution.trace_id = top_traces.trace_id
     order by top_traces.start_ts desc`,
    [params.project, since, limit],
  );
  return {
    project: params.project,
    windowMinutes: params.windowMinutes,
    traces: rows.map((r) => ({
      traceId: r.trace_id,
      spanId: r.span_id,
      name: r.name,
      route: r.route,
      httpStatusCode: r.http_status_code,
      clientAddress: r.client_address,
      country: r.country,
      city: r.city,
      region: r.region,
      startTs: r.start_ts,
    })),
  };
}

export interface MetricWindowParams {
  project: string;
  since: Date;
  until?: Date;
}

export interface MetricCatalogEntry {
  metricName: string;
  kind: MetricPointRow["kind"];
  pointCount: number;
  firstTs: Date;
  lastTs: Date;
  lastValue: number;
}

/** One row per metric the project reported in the window, with its latest point. */
export async function listMetricNames(pool: Pool, params: MetricWindowParams): Promise<MetricCatalogEntry[]> {
  const values = [params.project, params.since, params.until ?? null];
  type Row = {
    metric_name: string;
    kind: MetricPointRow["kind"];
    point_count: string;
    first_ts: Date;
    last_ts: Date;
    last_value: number;
  };
  // Per series through metric_samples (series_id, ts desc): the count is an
  // index-only scan and the latest point is one probe, so the cost follows the
  // number of series, not the number of points.
  const { rows: current } = await pool.query<Row>(
    `with agg as (
       select s.id, s.metric_name, s.kind, x.n, x.first_ts, l.ts as last_ts, l.value as last_value
         from metric_series s
         join lateral (
           select count(*) as n, min(m.ts) as first_ts from metric_samples m
            where m.series_id = s.id and m.ts >= $2 and m.ts <= coalesce($3::timestamptz, 'infinity')
         ) x on x.n > 0
         join lateral (
           select m.ts, m.value from metric_samples m
            where m.series_id = s.id and m.ts >= $2 and m.ts <= coalesce($3::timestamptz, 'infinity')
            order by m.ts desc limit 1
         ) l on true
        where s.project = $1
     )
     select distinct on (metric_name)
            metric_name, kind, last_ts, last_value,
            sum(n) over w as point_count, min(first_ts) over w as first_ts
       from agg
     window w as (partition by metric_name)
      order by metric_name asc, last_ts desc, id desc`,
    values,
  );
  // Points from before 0008 sit in metric_points_legacy until they expire. Read
  // it only when the window reaches them.
  const legacyWhere = "project = $1 and ts >= $2 and ts <= coalesce($3::timestamptz, 'infinity')";
  const { rows: hasLegacy } = await pool.query(
    `select 1 from metric_points_legacy where ${legacyWhere} limit 1`,
    values,
  );
  const legacy =
    hasLegacy.length === 0
      ? []
      : (
          await pool.query<Row>(
            `select distinct on (metric_name)
               metric_name, kind, ts as last_ts, value as last_value,
               count(*) over (partition by metric_name) as point_count,
               min(ts) over (partition by metric_name) as first_ts
             from metric_points_legacy
             where ${legacyWhere}
             order by metric_name asc, ts desc`,
            values,
          )
        ).rows;

  const byName = new Map<string, MetricCatalogEntry>();
  for (const r of [...legacy, ...current]) {
    const entry: MetricCatalogEntry = {
      metricName: r.metric_name,
      kind: r.kind,
      pointCount: Number(r.point_count),
      firstTs: r.first_ts,
      lastTs: r.last_ts,
      lastValue: r.last_value,
    };
    const seen = byName.get(r.metric_name);
    if (!seen) {
      byName.set(r.metric_name, entry);
      continue;
    }
    const newer = entry.lastTs > seen.lastTs ? entry : seen;
    byName.set(r.metric_name, {
      ...newer,
      pointCount: seen.pointCount + entry.pointCount,
      firstTs: entry.firstTs < seen.firstTs ? entry.firstTs : seen.firstTs,
    });
  }
  return [...byName.values()].sort((a, b) => (a.metricName < b.metricName ? -1 : a.metricName > b.metricName ? 1 : 0));
}

export interface QueryMetricsParams extends MetricWindowParams {
  metricName: string;
  limit?: number;
}

export interface MetricPoint {
  ts: Date;
  kind: MetricPointRow["kind"];
  value: number;
  attributes: Record<string, unknown>;
  /** The producer's resource (host.name, service.name): it tells apart series from different hosts. */
  resource: Record<string, unknown>;
}

export interface MetricSeriesResult {
  project: string;
  metricName: string;
  /** Whole-window stats — independent of `limit`, which only pages `points`. */
  summary: { count: number; min: number | null; max: number | null; avg: number | null };
  /** Newest first, so points[0] is the latest reading in the window. */
  points: MetricPoint[];
}

/**
 * Raw points + whole-window stats for one metric. A metric with several series
 * (e.g. hostmetrics' per-cpu/per-state points) interleaves them here — the
 * distinguishing labels stay in each point's `attributes`, so callers that need
 * per-series numbers group client-side. The summary collapses across all series.
 */
export async function queryMetrics(pool: Pool, params: QueryMetricsParams): Promise<MetricSeriesResult> {
  const conditions = ["project = $1", "metric_name = $2", "ts >= $3"];
  const values: unknown[] = [params.project, params.metricName, params.since];
  if (params.until) {
    values.push(params.until);
    conditions.push(`ts <= $${values.length}`);
  }
  const where = conditions.join(" and ");
  const limit = Math.min(params.limit ?? 100, 1000);
  const [summaryRes, pointsRes] = await Promise.all([
    pool.query<{ count: string; min: number | null; max: number | null; avg: number | null }>(
      `select count(*) as count, min(value) as min, max(value) as max, avg(value) as avg
       from metric_points where ${where}`,
      values,
    ),
    pool.query<{
      ts: Date;
      kind: MetricPointRow["kind"];
      value: number;
      attributes: Record<string, unknown> | null;
      resource: Record<string, unknown> | null;
    }>(
      `select ts, kind, value, attributes, resource from metric_points
       where ${where} order by ts desc limit $${values.length + 1}`,
      [...values, limit],
    ),
  ]);
  const summary = summaryRes.rows[0]!;
  return {
    project: params.project,
    metricName: params.metricName,
    summary: {
      count: Number(summary.count),
      min: summary.min,
      max: summary.max,
      avg: summary.avg,
    },
    points: pointsRes.rows.map((r) => ({
      ts: r.ts,
      kind: r.kind,
      value: r.value,
      attributes: r.attributes ?? {},
      resource: r.resource ?? {},
    })),
  };
}

export async function searchLogs(
  pool: Pool,
  params: { project: string; q: string; since: Date; limit?: number },
): Promise<LogRow[]> {
  const limit = Math.min(params.limit ?? 100, 1000);
  const { rows } = await pool.query<LogDbRow>(
    `select ${LOG_COLUMNS} from logs
     where project = $1 and ts >= $2 and (body ilike $3 or attributes::text ilike $3)
     order by ts desc limit $4`,
    [params.project, params.since, `%${params.q}%`, limit],
  );
  return rows.map(rowToLogRow);
}
