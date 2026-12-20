import type { LogRow, MetricPointRow, SpanRow } from "@sensorium/core";
import type { Pool } from "pg";
import { resolveSeries, touchLastMetric } from "../metrics.js";
import { formatTime, type ClickHouse } from "./client.js";

/** Series ids this process already copied into ClickHouse's metric_series, per client. */
const mirrored = new WeakMap<ClickHouse, Set<string>>();
const MIRROR_LIMIT = 500_000;

export async function chInsertLogs(ch: ClickHouse, rows: LogRow[]): Promise<number> {
  await ch.insert(
    "logs",
    rows.map((r) => ({
      project: r.project,
      ts: formatTime(r.ts),
      severity: r.severity,
      body: r.body,
      trace_id: r.traceId,
      span_id: r.spanId,
      resource: JSON.stringify(r.resource ?? {}),
      attributes: JSON.stringify(r.attributes ?? {}),
    })),
  );
  return rows.length;
}

/** A retried export inserts the same span again; ReplacingMergeTree keeps the newest copy. */
export async function chInsertSpans(ch: ClickHouse, rows: SpanRow[]): Promise<number> {
  await ch.insert(
    "spans",
    rows.map((r) => ({
      project: r.project,
      trace_id: r.traceId,
      span_id: r.spanId,
      parent_span_id: r.parentSpanId,
      name: r.name,
      kind: r.kind,
      start_ts: formatTime(r.startTs),
      end_ts: formatTime(r.endTs),
      duration_ms: r.durationMs,
      status_code: r.statusCode,
      http_status_code: r.httpStatusCode,
      resource: JSON.stringify(r.resource ?? {}),
      attributes: JSON.stringify(r.attributes ?? {}),
    })),
  );
  return rows.length;
}

/**
 * Samples go to ClickHouse with the series id from Postgres' metric_series, the one
 * dictionary of series. A series this process has not copied yet is copied first,
 * so a reader never finds a sample without its labels.
 */
export async function chInsertMetricPoints(ch: ClickHouse, pool: Pool, rows: MetricPointRow[]): Promise<number> {
  if (rows.length === 0) return 0;
  const ids = await resolveSeries(pool, rows);
  let seen = mirrored.get(ch);
  if (!seen) {
    seen = new Set();
    mirrored.set(ch, seen);
  }
  const fresh = new Map<string, MetricPointRow>();
  ids.forEach((id, i) => {
    if (!seen.has(id) && !fresh.has(id)) fresh.set(id, rows[i]!);
  });
  if (fresh.size > 0) {
    await ch.insert(
      "metric_series",
      [...fresh].map(([id, r]) => ({
        project: r.project,
        id,
        metric_name: r.metricName,
        kind: r.kind,
        attributes: JSON.stringify(r.attributes ?? {}),
        resource: JSON.stringify(r.resource ?? {}),
      })),
    );
    if (seen.size + fresh.size > MIRROR_LIMIT) seen.clear();
    for (const id of fresh.keys()) seen.add(id);
  }
  await ch.insert(
    "metric_samples",
    rows.map((r, i) => ({ project: r.project, series_id: ids[i], ts: formatTime(r.ts), value: r.value })),
  );
  await touchLastMetric(pool, rows.map((r) => r.project));
  return rows.length;
}
