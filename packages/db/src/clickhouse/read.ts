import type { LogRow, MetricPointRow, SpanRow } from "@sensorium/core";
import type { Pool } from "pg";
import type { AgentUsage, AgentUsageParams } from "../agent-usage.js";
import type { MetricBucketParams, MetricBucketSeries } from "../metrics.js";
import { ROLLUP_BUCKET_SECONDS } from "../metrics.js";
import {
  projectHealth,
  type ErrorSummary,
  type ListTracesResult,
  type MetricCatalogEntry,
  type MetricSeriesResult,
  type MetricWindowParams,
  type QueryLogsParams,
  type QueryMetricsParams,
  type ServiceHealth,
  type StorageStats,
  type TopSourceRoute,
  type TopSourcesResult,
} from "../queries.js";
import type { ClickHouse } from "./client.js";

/**
 * The read side on ClickHouse. Each function answers like its Postgres twin in
 * queries.ts, metrics.ts and agent-usage.ts, so the MCP tools return the same
 * shapes from either store; packages/db/test/contract.test.ts holds both to it.
 * Spans are read FINAL, so a span sent twice counts once, as the Postgres upsert does.
 */

/** The upper bound for an open window: DateTime64 holds dates up to 2299. */
const FAR_FUTURE = new Date("2299-01-01T00:00:00Z");
/** 2000-01-01, the origin buckets are aligned to (BUCKET_ORIGIN in metrics.ts). */
const BUCKET_ORIGIN_S = 946_684_800;

/** A string attribute, or null when absent or empty. */
const str = (col: string, key: string) => `nullIf(JSONExtractString(${col}, '${key}'), '')`;

/** Mirror of core's isOutboundSpan(). */
const OUTBOUND = `(JSONHas(attributes, 'http.client.name')
  or startsWith(lower(JSONExtractString(attributes, 'operation.name')), 'fetch')
  or kind = 'client')`;

/** Mirror of core's isInboundSpan(), the half OUTBOUND does not cover. */
const INBOUND = `(kind = 'server'
  or JSONHas(attributes, 'http.route')
  or JSONHas(attributes, 'url.path')
  or JSONHas(attributes, 'http.target')
  or JSONHas(attributes, 'vercel.matched_path'))`;

/** http.route, else the span name without a leading HTTP method (routeFromSpanSql). */
const ROUTE = `coalesce(${str("attributes", "http.route")}, replaceRegexpOne(name, '^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) ', ''))`;

const IS_ERROR_SPAN = "(status_code = 'error' or ifNull(http_status_code, 0) >= 400)";
const IS_ERROR_LOG = "upper(ifNull(severity, '')) in ('ERROR', 'FATAL')";

const json = (text: string | null): Record<string, unknown> => (text ? (JSON.parse(text) as Record<string, unknown>) : {});
const ms = (v: number | string) => new Date(Number(v));
const sinceMinutes = (minutes: number) => new Date(Date.now() - minutes * 60_000);

interface ChLog {
  project: string;
  ts_ms: number;
  severity: string | null;
  body: string | null;
  trace_id: string | null;
  span_id: string | null;
  resource: string;
  attributes: string;
}

const LOG_SELECT =
  "project, toUnixTimestamp64Milli(ts) as ts_ms, severity, body, trace_id, span_id, resource, attributes";

function toLogRow(r: ChLog): LogRow {
  return {
    project: r.project,
    ts: ms(r.ts_ms),
    severity: r.severity,
    body: r.body,
    traceId: r.trace_id,
    spanId: r.span_id,
    resource: json(r.resource),
    attributes: json(r.attributes),
  };
}

export async function chQueryLogs(ch: ClickHouse, params: QueryLogsParams): Promise<LogRow[]> {
  const where = ["project = {project:String}", "ts >= {since:DateTime64(3)}", "ts <= {until:DateTime64(3)}"];
  if (params.severity) where.push("upper(ifNull(severity, '')) = upper({severity:String})");
  if (params.contains) where.push("positionCaseInsensitiveUTF8(ifNull(body, ''), {contains:String}) > 0");
  if (params.traceId) where.push("trace_id = {traceId:String}");
  if (params.ip) where.push(`${str("attributes", "client.address")} = {ip:String}`);
  if (params.route) where.push(`${str("attributes", "http.route")} = {route:String}`);
  const rows = await ch.query<ChLog>(
    `select ${LOG_SELECT} from logs where ${where.join(" and ")} order by ts desc limit {limit:UInt32}`,
    {
      project: params.project,
      since: params.since,
      until: params.until ?? FAR_FUTURE,
      severity: params.severity ?? null,
      contains: params.contains ?? null,
      traceId: params.traceId ?? null,
      ip: params.ip ?? null,
      route: params.route ?? null,
      limit: Math.min(params.limit ?? 100, 1000),
    },
  );
  return rows.map(toLogRow);
}

export async function chSearchLogs(
  ch: ClickHouse,
  params: { project: string; q: string; since: Date; limit?: number },
): Promise<LogRow[]> {
  const rows = await ch.query<ChLog>(
    `select ${LOG_SELECT} from logs
      where project = {project:String} and ts >= {since:DateTime64(3)}
        and (positionCaseInsensitiveUTF8(ifNull(body, ''), {q:String}) > 0 or positionCaseInsensitiveUTF8(attributes, {q:String}) > 0)
      order by ts desc limit {limit:UInt32}`,
    { project: params.project, since: params.since, q: params.q, limit: Math.min(params.limit ?? 100, 1000) },
  );
  return rows.map(toLogRow);
}

export async function chQueryTraceSpans(ch: ClickHouse, params: { project: string; traceId: string }): Promise<SpanRow[]> {
  const rows = await ch.query<{
    project: string;
    trace_id: string;
    span_id: string;
    parent_span_id: string | null;
    name: string;
    kind: SpanRow["kind"];
    start_ms: number;
    end_ms: number;
    duration_ms: number;
    status_code: string | null;
    http_status_code: number | null;
    resource: string;
    attributes: string;
  }>(
    `select project, trace_id, span_id, parent_span_id, name, kind,
            toUnixTimestamp64Milli(start_ts) as start_ms, toUnixTimestamp64Milli(end_ts) as end_ms,
            duration_ms, status_code, http_status_code, resource, attributes
       from spans final
      where project = {project:String} and trace_id = {traceId:String}
      order by start_ts asc`,
    params,
  );
  return rows.map((r) => ({
    project: r.project,
    traceId: r.trace_id,
    spanId: r.span_id,
    parentSpanId: r.parent_span_id,
    name: r.name,
    kind: r.kind,
    startTs: ms(r.start_ms),
    endTs: ms(r.end_ms),
    durationMs: r.duration_ms,
    statusCode: r.status_code,
    httpStatusCode: r.http_status_code,
    resource: json(r.resource),
    attributes: json(r.attributes),
  }));
}

export async function chErrorSummary(ch: ClickHouse, params: { project: string; windowMinutes: number }): Promise<ErrorSummary> {
  const p = { project: params.project, since: sinceMinutes(params.windowMinutes) };
  const [logs, spans, top] = await Promise.all([
    ch.query<{ n: number }>(
      `select count() as n from logs where project = {project:String} and ts >= {since:DateTime64(3)} and ${IS_ERROR_LOG}`,
      p,
    ),
    ch.query<{ n: number }>(
      `select count() as n from spans final
        where project = {project:String} and start_ts >= {since:DateTime64(3)} and ${IS_ERROR_SPAN} and not ${OUTBOUND}`,
      p,
    ),
    ch.query<{ body: string; n: number; first_ms: number; last_ms: number }>(
      `select body, count() as n, toUnixTimestamp64Milli(min(ts)) as first_ms, toUnixTimestamp64Milli(max(ts)) as last_ms
         from logs
        where project = {project:String} and ts >= {since:DateTime64(3)} and ${IS_ERROR_LOG} and body is not null
        group by body order by n desc limit 5`,
      p,
    ),
  ]);
  return {
    project: params.project,
    windowMinutes: params.windowMinutes,
    errorLogCount: logs[0]?.n ?? 0,
    errorSpanCount: spans[0]?.n ?? 0,
    topMessages: top.map((r) => ({ body: r.body, count: r.n, firstSeen: ms(r.first_ms), lastSeen: ms(r.last_ms) })),
  };
}

/** quantilesExactInclusive interpolates like Postgres' percentile_cont. */
export async function chServiceHealth(
  ch: ClickHouse,
  params: { project: string; windowMinutes: number; service?: string; limit?: number },
): Promise<ServiceHealth> {
  const rows = await ch.query<{
    service: string | null;
    route: string;
    requests: number;
    errors: number;
    q: [number, number, number];
    max: number;
  }>(
    `select ${str("resource", "service.name")} as service, ${ROUTE} as route,
            count() as requests, countIf(${IS_ERROR_SPAN}) as errors,
            quantilesExactInclusive(0.5, 0.95, 0.99)(duration_ms) as q, max(duration_ms) as max
       from spans final
      where project = {project:String} and start_ts >= {since:DateTime64(3)}
        and ({service:Nullable(String)} is null or ${str("resource", "service.name")} = {service:Nullable(String)})
        and not ${OUTBOUND} and ${INBOUND}
      group by service, route
      order by requests desc, route asc
      limit {limit:UInt32}`,
    {
      project: params.project,
      since: sinceMinutes(params.windowMinutes),
      service: params.service ?? null,
      limit: Math.min(params.limit ?? 30, 1000),
    },
  );
  return {
    project: params.project,
    windowMinutes: params.windowMinutes,
    routes: rows.map((r) => ({
      service: r.service,
      route: r.route,
      requests: r.requests,
      errors: r.errors,
      p50Ms: r.q[0],
      p95Ms: r.q[1],
      p99Ms: r.q[2],
      maxMs: r.max,
    })),
  };
}

export async function chTopSources(
  ch: ClickHouse,
  params: { project: string; windowMinutes: number; limit?: number },
): Promise<TopSourcesResult> {
  const p = { project: params.project, since: sinceMinutes(params.windowMinutes), limit: Math.min(params.limit ?? 20, 1000) };
  // Spans and logs that carry a client.address, outbound spans left out (topSources in queries.ts).
  const combined = `(
    select ${str("attributes", "client.address")} as ip, ${str("attributes", "geo.country")} as country,
           ${str("attributes", "geo.city")} as city, ${str("attributes", "geo.region")} as region,
           start_ts as ts, ${IS_ERROR_SPAN} as is_error
      from spans final
     where project = {project:String} and start_ts >= {since:DateTime64(3)} and ip is not null and not ${OUTBOUND}
    union all
    select ${str("attributes", "client.address")} as ip, ${str("attributes", "geo.country")} as country,
           ${str("attributes", "geo.city")} as city, ${str("attributes", "geo.region")} as region,
           ts, ${IS_ERROR_LOG} as is_error
      from logs
     where project = {project:String} and ts >= {since:DateTime64(3)} and ip is not null
  )`;
  const [sources, countries] = await Promise.all([
    ch.query<{ ip: string; total: number; geo: [string | null, string | null, string | null] }>(
      `select ip, count() as total, argMax(tuple(country, city, region), ts) as geo
         from ${combined}
        group by ip order by total desc, ip asc limit {limit:UInt32}`,
      p,
    ),
    ch.query<{ country: string; total: number; errors: number }>(
      `select ifNull(country, 'unknown') as c, count() as total, countIf(is_error) as errors
         from ${combined}
        group by c order by total desc, c asc`,
      p,
    ).then((rows) => rows.map((r) => ({ ...r, country: (r as unknown as { c: string }).c }))),
  ]);
  const ips = sources.map((s) => s.ip);
  // The route of a request can sit on a sibling span of the one that carried the
  // ip, so routes and errors come from any inbound span in a trace the ip touched.
  const hits =
    ips.length === 0
      ? []
      : await ch.query<{ ip: string; route: string | null; n: number; errors: number }>(
          `select ip, route, count() as n, countIf(is_error) as errors from (
             select t.ip as ip, s.route as route, s.is_error as is_error
               from (
                 select distinct ${str("attributes", "client.address")} as ip, trace_id
                   from spans final
                  where project = {project:String} and start_ts >= {since:DateTime64(3)}
                    and ip in {ips:Array(String)} and not ${OUTBOUND}
               ) as t
               inner join (
                 select trace_id, ${ROUTE} as route, ${IS_ERROR_SPAN} as is_error
                   from spans final
                  where project = {project:String} and start_ts >= {since:DateTime64(3)} and not ${OUTBOUND} and ${INBOUND}
               ) as s on s.trace_id = t.trace_id
             union all
             select ${str("attributes", "client.address")} as ip, ${str("attributes", "http.route")} as route, ${IS_ERROR_LOG} as is_error
               from logs
              where project = {project:String} and ts >= {since:DateTime64(3)}
                and ip in {ips:Array(String)} and route is not null
           )
           group by ip, route`,
          { ...p, ips },
        );
  const errors = new Map<string, number>();
  const routes = new Map<string, TopSourceRoute[]>();
  for (const h of hits) {
    errors.set(h.ip, (errors.get(h.ip) ?? 0) + h.errors);
    if (h.route === null) continue;
    const list = routes.get(h.ip) ?? [];
    list.push({ route: h.route, count: h.n });
    routes.set(h.ip, list);
  }
  const byCount = (a: TopSourceRoute, b: TopSourceRoute) => b.count - a.count || (a.route < b.route ? -1 : a.route > b.route ? 1 : 0);
  return {
    project: params.project,
    windowMinutes: params.windowMinutes,
    sources: sources.map((s) => ({
      ip: s.ip,
      country: s.geo[0],
      city: s.geo[1],
      region: s.geo[2],
      requestCount: s.total,
      errorCount: errors.get(s.ip) ?? 0,
      topRoutes: (routes.get(s.ip) ?? []).sort(byCount).slice(0, 5),
    })),
    byCountry: countries.map((c) => ({ country: c.country, requestCount: c.total, errorCount: c.errors })),
  };
}

export async function chListTraces(
  ch: ClickHouse,
  params: { project: string; windowMinutes: number; limit?: number },
): Promise<ListTracesResult> {
  const rows = await ch.query<{
    trace_id: string;
    rep: [string, string, number | null, string];
    start_ms: number;
    who: [string | null, string | null, string | null, string | null] | null;
  }>(
    `with recent as (
       -- The earliest inbound span stands for its trace; on a tie the root, then the lowest span id.
       -- A tuple, so a null status is not skipped.
       select trace_id, argMin(tuple(span_id, name, http_status_code, ${ROUTE}), tuple(start_ts, parent_span_id is not null, span_id)) as rep,
              min(start_ts) as first_ts
         from spans final
        where project = {project:String} and start_ts >= {since:DateTime64(3)} and not ${OUTBOUND} and ${INBOUND}
        group by trace_id
        order by first_ts desc
        limit {limit:UInt32}
     ),
     attribution as (
       -- client.address and geo from any span of the trace, the earliest that has one.
       select trace_id,
              argMin(tuple(${str("attributes", "client.address")}, ${str("attributes", "geo.country")},
                           ${str("attributes", "geo.city")}, ${str("attributes", "geo.region")}),
                     tuple(not JSONHas(attributes, 'client.address'), start_ts)) as who
         from spans final
        where project = {project:String} and trace_id in (select trace_id from recent)
        group by trace_id
     )
     select recent.trace_id as trace_id, recent.rep as rep, toUnixTimestamp64Milli(recent.first_ts) as start_ms,
            attribution.who as who
       from recent left join attribution on attribution.trace_id = recent.trace_id
      order by recent.first_ts desc`,
    { project: params.project, since: sinceMinutes(params.windowMinutes), limit: Math.min(params.limit ?? 30, 1000) },
  );
  return {
    project: params.project,
    windowMinutes: params.windowMinutes,
    traces: rows.map((r) => ({
      traceId: r.trace_id,
      spanId: r.rep[0],
      name: r.rep[1],
      route: r.rep[3],
      httpStatusCode: r.rep[2],
      clientAddress: r.who?.[0] ?? null,
      country: r.who?.[1] ?? null,
      city: r.who?.[2] ?? null,
      region: r.who?.[3] ?? null,
      startTs: ms(r.start_ms),
    })),
  };
}

/** The series of one project (and metric), from the copy of Postgres' dictionary. */
const SERIES_IDS = "select id from metric_series where project = {project:String} and metric_name = {metric:String}";

export async function chListMetricNames(ch: ClickHouse, params: MetricWindowParams): Promise<MetricCatalogEntry[]> {
  const rows = await ch.query<{
    metric_name: string;
    kind: MetricPointRow["kind"];
    n: number;
    first_ms: number;
    last_ms: number;
    last_value: number;
  }>(
    // Per series first, along the sort key, then per metric: the join sees one row a series, not one a sample.
    `select s.metric_name as metric_name, argMax(s.kind, tuple(m.last_ts, m.series_id)) as kind, sum(m.n) as n,
            toUnixTimestamp64Milli(min(m.first_ts)) as first_ms, toUnixTimestamp64Milli(max(m.last_ts)) as last_ms,
            argMax(m.last_value, tuple(m.last_ts, m.series_id)) as last_value
       from (select series_id, count() as n, min(ts) as first_ts, max(ts) as last_ts, argMax(value, ts) as last_value
               from metric_samples
              where project = {project:String} and ts >= {since:DateTime64(3)} and ts <= {until:DateTime64(3)}
              group by series_id) as m
       inner join (select id, any(metric_name) as metric_name, any(kind) as kind
                     from metric_series where project = {project:String} group by id) as s on s.id = m.series_id
      group by s.metric_name
      order by s.metric_name asc`,
    { project: params.project, since: params.since, until: params.until ?? FAR_FUTURE },
  );
  return rows.map((r) => ({
    metricName: r.metric_name,
    kind: r.kind,
    pointCount: r.n,
    firstTs: ms(r.first_ms),
    lastTs: ms(r.last_ms),
    lastValue: r.last_value,
  }));
}

export async function chQueryMetrics(ch: ClickHouse, params: QueryMetricsParams): Promise<MetricSeriesResult> {
  const p = {
    project: params.project,
    metric: params.metricName,
    since: params.since,
    until: params.until ?? FAR_FUTURE,
    limit: Math.min(params.limit ?? 100, 1000),
  };
  const window = `project = {project:String} and series_id in (${SERIES_IDS})
    and ts >= {since:DateTime64(3)} and ts <= {until:DateTime64(3)}`;
  const [summary, points] = await Promise.all([
    ch.query<{ n: number; min: number | null; max: number | null; avg: number | null }>(
      `select count() as n, minOrNull(value) as min, maxOrNull(value) as max, avgOrNull(value) as avg
         from metric_samples where ${window}`,
      p,
    ),
    ch.query<{ ts_ms: number; kind: MetricPointRow["kind"]; value: number; attributes: string; resource: string }>(
      `select toUnixTimestamp64Milli(m.ts) as ts_ms, s.kind as kind, m.value as value, s.attributes as attributes, s.resource as resource
         from (select series_id, ts, value from metric_samples where ${window} order by ts desc limit {limit:UInt32}) as m
         inner join (select id, any(kind) as kind, any(attributes) as attributes, any(resource) as resource
                       from metric_series where project = {project:String} and metric_name = {metric:String} group by id) as s
           on s.id = m.series_id
        order by m.ts desc`,
      p,
    ),
  ]);
  const s = summary[0]!;
  return {
    project: params.project,
    metricName: params.metricName,
    summary: { count: s.n, min: s.min, max: s.max, avg: s.avg },
    points: points.map((r) => ({
      ts: ms(r.ts_ms),
      kind: r.kind,
      value: r.value,
      attributes: json(r.attributes),
      resource: json(r.resource),
    })),
  };
}

/** Buckets of stepSeconds per series, all from metric_rollups: the view keeps them current as samples arrive. */
export async function chQueryMetricBuckets(ch: ClickHouse, params: MetricBucketParams): Promise<MetricBucketSeries[]> {
  if (!Number.isInteger(params.stepSeconds) || params.stepSeconds < ROLLUP_BUCKET_SECONDS || params.stepSeconds % ROLLUP_BUCKET_SECONDS !== 0) {
    throw new Error(`step must be a multiple of ${ROLLUP_BUCKET_SECONDS} seconds`);
  }
  const rows = await ch.query<{
    kind: MetricPointRow["kind"];
    attributes: string;
    resource: string;
    ts_s: number;
    count: number;
    sum: number;
    min: number;
    max: number;
    last: number;
  }>(
    `select s.kind as kind, s.attributes as attributes, s.resource as resource, b.ts_s as ts_s,
            b.count as count, b.sum as sum, b.min as min, b.max as max, b.last as last
       from (
         select series_id,
                intDiv(toUnixTimestamp(bucket) - ${BUCKET_ORIGIN_S}, {step:UInt32}) * {step:UInt32} + ${BUCKET_ORIGIN_S} as ts_s,
                sum(count) as count, sum(sum) as sum, min(min) as min, max(max) as max, argMaxMerge(last) as last
           from metric_rollups
          where project = {project:String} and series_id in (${SERIES_IDS})
            and bucket >= {since:DateTime64(3)} and bucket < {until:DateTime64(3)}
          group by series_id, ts_s
          order by series_id, ts_s desc
          limit {limit:UInt32} by series_id
       ) as b
       inner join (select id, any(kind) as kind, any(attributes) as attributes, any(resource) as resource
                     from metric_series where project = {project:String} and metric_name = {metric:String} group by id) as s
         on s.id = b.series_id
      order by kind, attributes, resource, ts_s desc`,
    {
      project: params.project,
      metric: params.metricName,
      since: params.since,
      until: params.until ?? new Date(),
      step: params.stepSeconds,
      limit: Math.min(params.limit ?? 288, 2000),
    },
  );
  const series = new Map<string, MetricBucketSeries>();
  for (const r of rows) {
    const key = `${r.kind}\u0000${r.attributes}\u0000${r.resource}`;
    let s = series.get(key);
    if (!s) {
      s = { kind: r.kind, attributes: json(r.attributes), resource: json(r.resource), buckets: [] };
      series.set(key, s);
    }
    s.buckets.push({ ts: new Date(r.ts_s * 1000), count: r.count, avg: r.sum / r.count, min: r.min, max: r.max, last: r.last });
  }
  return [...series.values()];
}

/** A number attribute, or a numeric string, else null (numericAttr in agent-usage.ts). */
const num = (key: string) =>
  `coalesce(JSONExtract(attributes, '${key}', 'Nullable(Float64)'), toFloat64OrNull(JSONExtractString(attributes, '${key}')))`;
const GEN_AI = `(JSONHas(attributes, 'gen_ai.operation.name') or JSONHas(attributes, 'gen_ai.request.model')
  or JSONHas(attributes, 'gen_ai.provider.name') or JSONHas(attributes, 'gen_ai.system'))`;
const GEN_AI_ERROR = "(status_code = 'error' or JSONHas(attributes, 'error.type'))";

export async function chAgentUsage(ch: ClickHouse, params: AgentUsageParams): Promise<AgentUsage> {
  const where = `project = {project:String} and start_ts >= {since:DateTime64(3)} and start_ts <= {until:DateTime64(3)} and ${GEN_AI}`;
  const p = { project: params.project, since: params.since, until: params.until ?? FAR_FUTURE };
  const [models, tools, errorTypes] = await Promise.all([
    ch.query<{
      provider: string | null;
      model: string | null;
      operation: string | null;
      calls: number;
      errors: number;
      input_tokens: number | null;
      output_tokens: number | null;
      avg_ms: number | null;
    }>(
      `select coalesce(${str("attributes", "gen_ai.provider.name")}, ${str("attributes", "gen_ai.system")}) as provider,
              coalesce(${str("attributes", "gen_ai.response.model")}, ${str("attributes", "gen_ai.request.model")}) as model,
              ${str("attributes", "gen_ai.operation.name")} as operation,
              count() as calls, countIf(${GEN_AI_ERROR}) as errors,
              sum(coalesce(${num("gen_ai.usage.input_tokens")}, ${num("gen_ai.usage.prompt_tokens")})) as input_tokens,
              sum(coalesce(${num("gen_ai.usage.output_tokens")}, ${num("gen_ai.usage.completion_tokens")})) as output_tokens,
              avgOrNull(duration_ms) as avg_ms
         from spans final
        where ${where} and JSONExtractString(attributes, 'gen_ai.operation.name') != 'execute_tool'
        group by provider, model, operation
        order by calls desc
        limit 100`,
      p,
    ),
    ch.query<{ tool: string; calls: number; errors: number; avg_ms: number | null; max_ms: number | null }>(
      `select ${str("attributes", "gen_ai.tool.name")} as tool, count() as calls, countIf(${GEN_AI_ERROR}) as errors,
              avgOrNull(duration_ms) as avg_ms, maxOrNull(duration_ms) as max_ms
         from spans final
        where ${where} and tool is not null
        group by tool
        order by calls desc
        limit 100`,
      p,
    ),
    ch.query<{ type: string; n: number }>(
      `select coalesce(${str("attributes", "error.type")}, 'error') as type, count() as n
         from spans final
        where ${where} and ${GEN_AI_ERROR}
        group by type
        order by n desc
        limit 20`,
      p,
    ),
  ]);
  const n = (v: number | null) => (v === null ? 0 : Number(v));
  return {
    models: models.map((r) => ({
      provider: r.provider,
      model: r.model,
      operation: r.operation,
      calls: r.calls,
      errors: r.errors,
      inputTokens: n(r.input_tokens),
      outputTokens: n(r.output_tokens),
      avgDurationMs: r.avg_ms,
    })),
    tools: tools.map((r) => ({ tool: r.tool, calls: r.calls, errors: r.errors, avgDurationMs: r.avg_ms, maxDurationMs: r.max_ms })),
    errorTypes: errorTypes.map((r) => ({ type: r.type, count: r.n })),
  };
}

const TABLES = ["metric_samples", "metric_rollups", "spans", "logs"] as const;

/**
 * Sizes and day ranges from system.parts; ClickHouse has no default partition and needs no days ahead.
 * Tables are partitioned by toDate of a DateTime64, so parts carry min_time and max_time; min_date stays 1970.
 * An empty part, left by a delete, has a min_time of 1970 and is skipped.
 */
export async function chStorageStats(ch: ClickHouse, pool: Pool): Promise<StorageStats> {
  const parts = await ch.query<{ table: string; bytes: number; partitions: number; oldest: string; newest: string }>(
    `select table, sum(bytes_on_disk) as bytes, uniqExact(partition) as partitions,
            toString(toDate(minIf(min_time, rows > 0))) as oldest, toString(toDate(maxIf(max_time, rows > 0))) as newest
       from system.parts
      where database = currentDatabase() and active
      group by table`,
  );
  const [series] = await ch.query<{ n: number }>("select uniqExact(id) as n from metric_series");
  const [rolled] = await ch.query<{ s: number | null }>("select toUnixTimestamp(maxOrNull(bucket)) as s from metric_rollups");
  const byTable = new Map(parts.map((p) => [p.table, p]));
  const day = (d: string | undefined) => (d && d !== "1970-01-01" ? d : null);
  return {
    databaseBytes: parts.reduce((sum, p) => sum + Number(p.bytes), 0),
    tables: TABLES.map((table) => {
      const p = byTable.get(table);
      return {
        table,
        bytes: Number(p?.bytes ?? 0),
        partitions: Number(p?.partitions ?? 0),
        oldestDay: day(p?.oldest),
        newestDay: day(p?.newest),
        daysAhead: null,
        defaultRows: 0,
      };
    }),
    metrics: { series: series?.n ?? 0, rolledUntil: rolled?.s ? new Date(rolled.s * 1000) : null },
    ...(await projectHealth(pool)),
  };
}
