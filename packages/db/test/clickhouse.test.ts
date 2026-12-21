import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { LogRow, MetricPointRow, SpanRow } from "@sensorium/core";
import { Pool } from "pg";
import { backfillDay, backfillRollupDay, backfillSeries, ceilToBucket, compareDays, floorToBucket, SIGNALS } from "../src/clickhouse/backfill.js";
import { ClickHouse, ClickHouseError } from "../src/clickhouse/client.js";
import { runClickHouseMigrations, splitStatements } from "../src/clickhouse/migrate.js";
import { chInsertLogs } from "../src/clickhouse/write.js";
import { insertMetricPoints } from "../src/metrics.js";
import { runMigrations } from "../src/migrate.js";
import { createProject, insertLogs, insertSpans } from "../src/queries.js";
import { DEFAULT_RETENTION, ensurePartitions, partitionName, utcDay } from "../src/retention.js";
import { clickhouseReader, createWriter, storeConfigFromEnv } from "../src/store.js";

const DATABASE_URL = process.env.DATABASE_URL;
const CLICKHOUSE_URL = process.env.CLICKHOUSE_URL;

describe("store config", () => {
  test("defaults to Postgres and needs CLICKHOUSE_URL for anything else", () => {
    expect(storeConfigFromEnv({})).toEqual({ clickhouseUrl: undefined, write: "postgres", read: "postgres" });
    expect(() => storeConfigFromEnv({ SENSORIUM_WRITE: "both" })).toThrow("CLICKHOUSE_URL");
    expect(() => storeConfigFromEnv({ SENSORIUM_READ: "elastic" })).toThrow("SENSORIUM_READ");
    expect(storeConfigFromEnv({ SENSORIUM_WRITE: "both", CLICKHOUSE_URL: "http://x:8123/db" }).write).toBe("both");
  });

  test("a ClickHouse parse error is permanent, a server error is not", () => {
    expect(new ClickHouseError(400, "Code: 27. DB::Exception: Cannot parse input").permanent).toBe(true);
    expect(new ClickHouseError(500, "Code: 241. DB::Exception: Memory limit exceeded").permanent).toBe(false);
    expect(new ClickHouseError(503, "no body").chCode).toBeNull();
  });

  test("splitStatements drops comments and splits at a semicolon that ends a line", () => {
    expect(splitStatements("-- a\ncreate table a (x int);\n\n-- b\ncreate table b (y int);\n")).toEqual([
      "create table a (x int)",
      "create table b (y int)",
    ]);
  });
});

describe("ClickHouse client concurrency", () => {
  // A stand-in server that answers after a pause and counts the requests in flight.
  function slowServer(delayMs: number) {
    const seen = { now: 0, peak: 0, delayMs };
    const server = Bun.serve({
      port: 0,
      fetch: async () => {
        seen.peak = Math.max(seen.peak, ++seen.now);
        await Bun.sleep(seen.delayMs);
        seen.now--;
        return new Response('{"x":1}\n');
      },
    });
    return { server, seen };
  }

  test("maxConcurrent queues a burst instead of starting it all at once", async () => {
    const { server, seen } = slowServer(20);
    try {
      const ch = new ClickHouse(`http://u:p@127.0.0.1:${server.port}/db`, { maxConcurrent: 3 });
      const rows = await Promise.all(Array.from({ length: 30 }, () => ch.query<{ x: number }>("select 1 as x")));
      expect(rows.every((r) => r[0]?.x === 1)).toBe(true);
      expect(seen.peak).toBe(3);
    } finally {
      void server.stop(true);
    }
  });

  test("time spent waiting for a slot counts against the timeout", async () => {
    const { server, seen } = slowServer(400);
    try {
      const ch = new ClickHouse(`http://u:p@127.0.0.1:${server.port}/db`, { maxConcurrent: 1, timeoutMs: 250 });
      const t0 = Date.now();
      const results = await Promise.allSettled([ch.query("select 1"), ch.query("select 2")]);
      expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
      expect(Date.now() - t0).toBeLessThan(1_000);
      // Both timeouts give their slot back, so the same client still runs the next query.
      seen.delayMs = 10;
      expect(await ch.query<{ x: number }>("select 1")).toEqual([{ x: 1 }]);
    } finally {
      void server.stop(true);
    }
  });

  test("without maxConcurrent every request starts at once", async () => {
    const { server, seen } = slowServer(50);
    try {
      const ch = new ClickHouse(`http://u:p@127.0.0.1:${server.port}/db`);
      await Promise.all(Array.from({ length: 8 }, () => ch.query("select 1")));
      expect(seen.peak).toBe(8);
    } finally {
      void server.stop(true);
    }
  });
});

describe.skipIf(!DATABASE_URL || !CLICKHOUSE_URL)("ClickHouse migrations, dual write and backfill (integration)", () => {
  let pool: Pool;
  let ch: ClickHouse;
  const project = `chmove-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL });
    await runMigrations(pool);
    await createProject(pool, project, `token-${project}`);
    // A database of its own: backfill deletes and copies whole days.
    const url = new URL(CLICKHOUSE_URL!);
    const admin = new ClickHouse(url.toString());
    const name = `sensorium_backfill_${process.pid}`;
    await admin.exec(`drop database if exists ${name}`);
    await admin.exec(`create database ${name}`);
    url.pathname = `/${name}`;
    ch = new ClickHouse(url.toString());
  });

  afterAll(async () => {
    await ch.exec(`drop database if exists ${ch.database}`);
    await pool.end();
  });

  test("migrations apply once and set each TTL from the retention settings", async () => {
    const first = await runClickHouseMigrations(ch, DEFAULT_RETENTION);
    expect(first.applied).toEqual(["0001_init.sql"]);
    const again = await runClickHouseMigrations(ch, DEFAULT_RETENTION);
    expect(again.applied).toEqual([]);
    const ttl = async (table: string) =>
      (await ch.query<{ e: string }>("select engine_full as e from system.tables where database = currentDatabase() and name = {t:String}", { t: table }))[0]!.e;
    expect(await ttl("spans")).toContain(`toIntervalDay(${DEFAULT_RETENTION.spanDays})`);
    await runClickHouseMigrations(ch, { ...DEFAULT_RETENTION, spanDays: 3 });
    expect(await ttl("spans")).toContain("toIntervalDay(3)");
    expect(await ttl("metric_samples")).toContain(`toIntervalDay(${DEFAULT_RETENTION.metricDays})`);
  });

  test("backfill copies what only Postgres has, and compare finds the counts equal", async () => {
    const now = Date.now();
    const today = utcDay(new Date(now));
    // Rows from earlier today, written to Postgres only, as before dual-write began.
    const at = (minutes: number) => new Date(Math.max(today.getTime(), now - minutes * 60_000));
    const spans: SpanRow[] = Array.from({ length: 30 }, (_, i) => ({
      project,
      traceId: i.toString(16).padStart(32, "0"),
      spanId: i.toString(16).padStart(16, "0"),
      parentSpanId: null,
      name: "GET /",
      kind: "server",
      startTs: at(20 + i),
      endTs: at(20 + i),
      durationMs: i,
      statusCode: "unset",
      httpStatusCode: 200,
      resource: { "service.name": "web" },
      attributes: { "http.route": "/" },
    }));
    const logs: LogRow[] = Array.from({ length: 12 }, (_, i) => ({
      project,
      ts: at(15 + i),
      severity: "INFO",
      body: `line ${i}`,
      traceId: null,
      spanId: null,
      resource: {},
      attributes: {},
    }));
    const points: MetricPointRow[] = Array.from({ length: 40 }, (_, i) => ({
      project,
      metricName: "cpu",
      ts: at(10 + i),
      kind: "gauge",
      value: i,
      attributes: { core: String(i % 4) },
      resource: { "host.name": "a" },
    }));
    await insertSpans(pool, spans);
    await insertLogs(pool, logs);
    await insertMetricPoints(pool, points);
    const before = new Date(now);
    const missing = await compareDays(ch, pool, [today], before, project);
    expect(missing.every((r) => r.clickhouse === 0 && r.postgres > 0)).toBe(true);

    // Dual-write starts: a new row lands in both.
    const writer = createWriter(pool, ch, "both");
    await writer.insertLogs([{ ...logs[0]!, ts: new Date(now), body: "after" }]);

    await backfillSeries(ch, pool);
    for (const signal of SIGNALS) await backfillDay(ch, pool, signal, today, before);
    // A second run changes nothing: each run deletes before it copies.
    for (const signal of SIGNALS) await backfillDay(ch, pool, signal, today, before);

    const counts = await compareDays(ch, pool, [today], new Date(now + 1), project);
    for (const r of counts) expect({ signal: r.signal, n: r.clickhouse }).toEqual({ signal: r.signal, n: r.postgres });
    expect(counts.find((r) => r.signal === "logs")!.postgres).toBe(13);

    const reader = clickhouseReader(pool, ch);
    const series = await reader.queryMetrics({ project, metricName: "cpu", since: today });
    expect(series.summary.count).toBe(40);
    expect(series.points[0]!.resource).toEqual({ "host.name": "a" });
    const buckets = await reader.queryMetricBuckets({ project, metricName: "cpu", since: today, stepSeconds: 86_400 });
    expect(buckets.reduce((n, s) => n + s.buckets.reduce((m, b) => m + b.count, 0), 0)).toBe(40);
    const stats = await reader.storageStats();
    const spanStats = stats.tables.find((t) => t.table === "spans")!;
    expect(spanStats.bytes).toBeGreaterThan(0);
    // The day range comes from the parts' min_time and max_time; min_date is 1970 for these tables.
    expect(spanStats.newestDay).toBe(today.toISOString().slice(0, 10));
    expect(spanStats.oldestDay! <= spanStats.newestDay!).toBe(true);
  });

  test("backfill with a start copies only a window ClickHouse missed, and leaves the rest alone", async () => {
    const now = Date.now();
    const today = utcDay(new Date(now));
    // The rows of the test above, 10 to 50 minutes old: lose the 5-minute buckets around 20 to 35 minutes ago.
    const from = new Date(Math.max(today.getTime(), floorToBucket(new Date(now - 35 * 60_000)).getTime()));
    const before = ceilToBucket(new Date(now - 20 * 60_000));
    const range = { from, to: before };
    for (const [t, col] of [["metric_samples", "ts"], ["metric_rollups", "bucket"], ["spans", "start_ts"], ["logs", "ts"]] as const) {
      await ch.exec(`alter table ${t} delete where ${col} >= {from:DateTime64(3)} and ${col} < {to:DateTime64(3)}`, range, { mutations_sync: 2 });
    }
    // A row only ClickHouse has, outside the window: a repair must not touch it.
    await chInsertLogs(ch, [{ project, ts: new Date(now), severity: "INFO", body: "only in clickhouse", traceId: null, spanId: null, resource: {}, attributes: {} }]);
    const lost = await compareDays(ch, pool, [today], new Date(now + 1), project);
    expect(lost.some((r) => r.clickhouse < r.postgres)).toBe(today.getTime() < before.getTime());

    for (const signal of SIGNALS) await backfillDay(ch, pool, signal, today, before, from);

    const counts = await compareDays(ch, pool, [today], new Date(now + 1), project);
    for (const r of counts) expect({ signal: r.signal, n: r.clickhouse }).toEqual({ signal: r.signal, n: r.postgres + (r.signal === "logs" ? 1 : 0) });
    const reader = clickhouseReader(pool, ch);
    const buckets = await reader.queryMetricBuckets({ project, metricName: "cpu", since: today, stepSeconds: 86_400 });
    expect(buckets.reduce((n, s) => n + s.buckets.reduce((m, b) => m + b.count, 0), 0)).toBe(40);
  }, 60_000);

  test("backfill copies Postgres rollups for a day with no raw samples left", async () => {
    // A day long past metric retention: only its 5-minute rollups are left in Postgres.
    const day = utcDay(new Date(), -40);
    await ensurePartitions(pool, 0, day, "metric_rollups");
    const { rows } = await pool.query<{ id: string }>("select id from metric_series where project = $1 and metric_name = 'cpu' limit 2", [project]);
    expect(rows.length).toBe(2);
    const table = partitionName(day, "metric_rollups");
    // The day is shared with earlier runs of this test against the same database.
    await pool.query(`delete from ${table}`);
    for (const [i, { id }] of rows.entries()) {
      for (const minutes of [0, 5, 10]) {
        await pool.query(`insert into ${table} (series_id, bucket, count, sum, min, max, last) values ($1, $2, $3, $4, $5, $6, $7)`, [
          id,
          new Date(day.getTime() + minutes * 60_000),
          10,
          10 * (i + minutes),
          i,
          i + minutes,
          i + minutes,
        ]);
      }
    }
    await backfillSeries(ch, pool);
    expect(await backfillRollupDay(ch, pool, day)).toBe(6);
    // Again: each run deletes the day before it copies.
    expect(await backfillRollupDay(ch, pool, day)).toBe(6);
    const reader = clickhouseReader(pool, ch);
    const buckets = await reader.queryMetricBuckets({ project, metricName: "cpu", since: day, until: utcDay(day, 1), stepSeconds: 3600 });
    const flat = buckets.flatMap((s) => s.buckets);
    expect(flat.reduce((n, b) => n + b.count, 0)).toBe(60);
    expect(Math.max(...flat.map((b) => b.last))).toBe(11);
  });

  test("a ClickHouse that accepts and never answers costs one timeout, not the export", async () => {
    const hang = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
    try {
      const errors: string[] = [];
      const slow = new ClickHouse(`http://u:p@127.0.0.1:${hang.port}/db`, { timeoutMs: 300 });
      const writer = createWriter(pool, slow, "both", (signal) => errors.push(signal));
      const t0 = Date.now();
      expect(
        await writer.insertLogs([{ project, ts: new Date(), severity: "INFO", body: "y", traceId: null, spanId: null, resource: {}, attributes: {} }]),
      ).toBe(1);
      expect(Date.now() - t0).toBeLessThan(3_000);
      expect(errors).toEqual(["logs"]);
    } finally {
      void hang.stop(true);
    }
  });

  test("a failed ClickHouse write in both mode does not fail the export", async () => {
    const errors: string[] = [];
    const broken = new ClickHouse("http://nobody:wrong@127.0.0.1:1/none", { timeoutMs: 2_000 });
    const writer = createWriter(pool, broken, "both", (signal) => errors.push(signal));
    expect(await writer.insertLogs([{ project, ts: new Date(), severity: "INFO", body: "x", traceId: null, spanId: null, resource: {}, attributes: {} }])).toBe(1);
    expect(errors).toEqual(["logs"]);
    expect(await writer.ready()).toBe(true);
    expect(await createWriter(pool, broken, "clickhouse").ready()).toBe(false);
  });
});
