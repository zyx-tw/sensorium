import type { Pool, PoolClient } from "pg";
import { partitionName, utcDay, type PartitionedTable } from "../retention.js";
import { formatTime, type ClickHouse } from "./client.js";

/**
 * Copies history from Postgres into ClickHouse for a move (#61), and compares the two.
 *
 * Dual-write starts at some instant; everything before `before` comes from Postgres.
 * `before` is rounded up to a 5-minute bucket, and for each day the ClickHouse rows
 * before it are deleted and copied again, so a run can be repeated and a rollup
 * bucket is never half from each side. Rows stream through a cursor, so neither side
 * holds a day in memory, and no Postgres credential is ever sent to ClickHouse.
 */

export type Signal = "metrics" | "spans" | "logs";
export const SIGNALS: readonly Signal[] = ["metrics", "spans", "logs"];

const BATCH = 50_000;
const BUCKET_MS = 300_000;

export function ceilToBucket(d: Date): Date {
  return new Date(Math.ceil(d.getTime() / BUCKET_MS) * BUCKET_MS);
}

export function floorToBucket(d: Date): Date {
  return new Date(Math.floor(d.getTime() / BUCKET_MS) * BUCKET_MS);
}

const dayString = (day: Date) => day.toISOString().slice(0, 10);

const PG_TABLE: Record<Signal, PartitionedTable> = { metrics: "metric_samples", spans: "spans", logs: "logs" };
const CH_TIME: Record<Signal, string> = { metrics: "ts", spans: "start_ts", logs: "ts" };
const CH_TABLE: Record<Signal, string> = { metrics: "metric_samples", spans: "spans", logs: "logs" };

async function pgPartitionExists(pool: Pool | PoolClient, name: string): Promise<boolean> {
  const { rows } = await pool.query<{ ok: boolean }>("select to_regclass($1) is not null as ok", [name]);
  return rows[0]!.ok;
}

/** The day partitions Postgres still has for a signal, oldest first. */
export async function pgDays(pool: Pool, signal: Signal): Promise<Date[]> {
  const prefix = PG_TABLE[signal];
  const { rows } = await pool.query<{ relname: string }>(
    `select c.relname from pg_inherits i join pg_class c on c.oid = i.inhrelid
      where i.inhparent = $1::regclass and c.relname ~ ('^' || $1 || '_[0-9]{8}$') order by c.relname`,
    [prefix],
  );
  return rows.map((r) => {
    const d = r.relname.slice(-8);
    return new Date(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T00:00:00Z`);
  });
}

/** Streams a SELECT through a cursor, BATCH rows at a time. */
async function stream<T>(pool: Pool, sql: string, values: unknown[], each: (rows: T[]) => Promise<void>): Promise<number> {
  const client = await pool.connect();
  let total = 0;
  try {
    await client.query("begin read only");
    await client.query(`declare backfill no scroll cursor for ${sql}`, values);
    for (;;) {
      const { rows } = await client.query<T & object>(`fetch ${BATCH} from backfill`);
      if (rows.length === 0) break;
      await each(rows);
      total += rows.length;
    }
    await client.query("commit");
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return total;
}

/** Copies the whole series dictionary; ReplacingMergeTree folds the copies. */
export async function backfillSeries(ch: ClickHouse, pool: Pool): Promise<number> {
  return stream<{ project: string; id: string; metric_name: string; kind: string; attributes: unknown; resource: unknown }>(
    pool,
    "select project, id, metric_name, kind, attributes, resource from metric_series",
    [],
    (rows) =>
      ch.insert(
        "metric_series",
        rows.map((r) => ({
          project: r.project,
          id: r.id,
          metric_name: r.metric_name,
          kind: r.kind,
          attributes: JSON.stringify(r.attributes ?? {}),
          resource: JSON.stringify(r.resource ?? {}),
        })),
      ),
  );
}

/** Copies one UTC day of one signal, the part before `before`. Returns the rows copied. */
export async function backfillDay(ch: ClickHouse, pool: Pool, signal: Signal, day: Date, before: Date, after?: Date): Promise<number> {
  // `after` narrows the copy to part of the day, such as a window whose ClickHouse writes failed.
  // Give it on a 5-minute bucket, since the rollups of the window are deleted and rebuilt with it.
  const from = new Date(Math.max(utcDay(day).getTime(), after?.getTime() ?? 0));
  const to = new Date(Math.min(utcDay(day, 1).getTime(), before.getTime()));
  if (to <= from) return 0;
  const table = partitionName(utcDay(day), PG_TABLE[signal]);
  if (!(await pgPartitionExists(pool, table))) return 0;
  const range = { from, to };
  const time = CH_TIME[signal];
  // mutations_sync waits until the rows are gone, so the copy cannot be deleted with them.
  const del = async (t: string, col: string) =>
    ch.exec(`alter table ${t} delete where ${col} >= {from:DateTime64(3)} and ${col} < {to:DateTime64(3)}`, range, {
      mutations_sync: 2,
    });
  await del(CH_TABLE[signal], time);
  if (signal === "metrics") await del("metric_rollups", "bucket");

  if (signal === "metrics") {
    return stream<{ project: string; series_id: string; ts: Date; value: number }>(
      pool,
      `select s.project, m.series_id, m.ts, m.value from ${table} m join metric_series s on s.id = m.series_id
        where m.ts >= $1 and m.ts < $2`,
      [from, to],
      (rows) =>
        ch.insert(
          "metric_samples",
          rows.map((r) => ({ project: r.project, series_id: r.series_id, ts: formatTime(r.ts), value: r.value })),
        ),
    );
  }
  if (signal === "spans") {
    return stream<{
      project: string;
      trace_id: string;
      span_id: string;
      parent_span_id: string | null;
      name: string;
      kind: string;
      start_ts: Date;
      end_ts: Date;
      duration_ms: number;
      status_code: string | null;
      http_status_code: number | null;
      resource: unknown;
      attributes: unknown;
    }>(
      pool,
      `select project, trace_id, span_id, parent_span_id, name, kind, start_ts, end_ts, duration_ms, status_code,
              http_status_code, resource, attributes
         from ${table} where start_ts >= $1 and start_ts < $2`,
      [from, to],
      (rows) =>
        ch.insert(
          "spans",
          rows.map((r) => ({
            project: r.project,
            trace_id: r.trace_id,
            span_id: r.span_id,
            parent_span_id: r.parent_span_id,
            name: r.name,
            kind: r.kind,
            start_ts: formatTime(r.start_ts),
            end_ts: formatTime(r.end_ts),
            duration_ms: r.duration_ms,
            status_code: r.status_code,
            http_status_code: r.http_status_code,
            resource: JSON.stringify(r.resource ?? {}),
            attributes: JSON.stringify(r.attributes ?? {}),
            // A copied row was ingested at its own time, not now: a poller that pages on
            // ingested_at must not see a day of history as new.
            ingested_at: formatTime(r.start_ts),
          })),
        ),
    );
  }
  return stream<{
    project: string;
    ts: Date;
    severity: string | null;
    body: string | null;
    trace_id: string | null;
    span_id: string | null;
    resource: unknown;
    attributes: unknown;
  }>(
    pool,
    `select project, ts, severity, body, trace_id, span_id, resource, attributes from ${table} where ts >= $1 and ts < $2`,
    [from, to],
    (rows) =>
      ch.insert(
        "logs",
        rows.map((r) => ({
          project: r.project,
          ts: formatTime(r.ts),
          severity: r.severity,
          body: r.body,
          trace_id: r.trace_id,
          span_id: r.span_id,
          resource: JSON.stringify(r.resource ?? {}),
          attributes: JSON.stringify(r.attributes ?? {}),
          ingested_at: formatTime(r.ts),
        })),
      ),
  );
}

/**
 * Copies Postgres' 5-minute rollups for the days that no longer have raw samples
 * there (older than metric retention); later days are rebuilt from the samples.
 */
export async function backfillRollupDay(ch: ClickHouse, pool: Pool, day: Date): Promise<number> {
  const from = utcDay(day);
  const to = utcDay(day, 1);
  const table = partitionName(from, "metric_rollups");
  if (!(await pgPartitionExists(pool, table))) return 0;
  await ch.exec("alter table metric_rollups delete where bucket >= {from:DateTime64(3)} and bucket < {to:DateTime64(3)}", { from, to }, {
    mutations_sync: 2,
  });
  return stream<{ project: string; series_id: string; bucket: Date; count: number; sum: number; min: number; max: number; last: number }>(
    pool,
    `select s.project, r.series_id, r.bucket, r.count, r.sum, r.min, r.max, r.last
       from ${table} r join metric_series s on s.id = r.series_id`,
    [],
    (rows) =>
      ch.insertSelect(
        `insert into metric_rollups
         select project, series_id, bucket, sum(count), sum(sum), min(min), max(max), argMaxState(last, toDateTime64(bucket, 3))
           from input('project String, series_id UInt64, bucket DateTime(''UTC''), count UInt64, sum Float64, min Float64, max Float64, last Float64')
          group by project, series_id, bucket`,
        rows.map((r) => ({ ...r, bucket: formatTime(r.bucket) })),
      ),
  );
}

export interface DayCount {
  day: string;
  signal: Signal;
  postgres: number;
  clickhouse: number;
}

/** Rows per UTC day and signal in each store. Spans count once per (trace, span, start), as Postgres keys them. */
export async function compareDays(
  ch: ClickHouse,
  pool: Pool,
  days: Date[],
  until: Date = new Date(),
  project?: string,
): Promise<DayCount[]> {
  const out: DayCount[] = [];
  for (const day of days) {
    const from = utcDay(day);
    const to = new Date(Math.min(utcDay(day, 1).getTime(), until.getTime()));
    for (const signal of SIGNALS) {
      const table = partitionName(from, PG_TABLE[signal]);
      const time = signal === "spans" ? "start_ts" : "ts";
      const pg = (await pgPartitionExists(pool, table))
        ? Number(
            (
              await pool.query<{ n: string }>(
                signal === "metrics" && project
                  ? `select count(*) as n from ${table} m join metric_series s on s.id = m.series_id where ts >= $1 and ts < $2 and s.project = $3`
                  : `select count(*) as n from ${table} where ${time} >= $1 and ${time} < $2${project ? " and project = $3" : ""}`,
                project ? [from, to, project] : [from, to],
              )
            ).rows[0]!.n,
          )
        : 0;
      const expr = signal === "spans" ? "uniqExact(project, trace_id, span_id, start_ts)" : "count()";
      const [c] = await ch.query<{ n: number }>(
        `select ${expr} as n from ${CH_TABLE[signal]}
          where ${CH_TIME[signal]} >= {from:DateTime64(3)} and ${CH_TIME[signal]} < {to:DateTime64(3)}
            and ({project:Nullable(String)} is null or project = {project:Nullable(String)})`,
        { from, to, project: project ?? null },
      );
      out.push({ day: dayString(from), signal, postgres: pg, clickhouse: c?.n ?? 0 });
    }
  }
  return out;
}
