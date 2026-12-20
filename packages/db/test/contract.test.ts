import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mapOtlpMetricsToRows, type LogRow, type MetricPointRow, type SpanRow } from "@sensorium/core";
import { Pool } from "pg";
import { insertMetricPoints } from "../src/metrics.js";
import { runMigrations } from "../src/migrate.js";
import { createProject, errorSummary, insertLogs, insertSpans, queryMetrics, serviceHealth } from "../src/queries.js";

// The answers the MCP tools must give on a fixed data set, whatever stores it.
// Each answer is known exactly, so a store that guesses or samples fails.
const DATABASE_URL = process.env.DATABASE_URL;

const hex = (n: number, width: number) => n.toString(16).padStart(width, "0");

/** 100 search spans of 1..100 ms, 20 order spans with 5 failing, and one outbound call that must not count. */
function fixtureSpans(project: string, now: number): SpanRow[] {
  const spans: SpanRow[] = [];
  const span = (i: number, name: string, durationMs: number, extra: Partial<SpanRow> = {}): SpanRow => {
    const startTs = new Date(now - 30 * 60_000 + i * 1000);
    return {
      project,
      traceId: hex(i + 1, 32),
      spanId: hex(i + 1, 16),
      parentSpanId: null,
      name,
      kind: "server",
      startTs,
      endTs: new Date(startTs.getTime() + durationMs),
      durationMs,
      statusCode: "unset",
      httpStatusCode: 200,
      resource: { "service.name": "shop-api" },
      attributes: {},
      ...extra,
    };
  };
  for (let i = 0; i < 100; i++) spans.push(span(i, "GET /api/search", i + 1, { attributes: { "http.route": "/api/search" } }));
  for (let i = 0; i < 20; i++) {
    spans.push(
      span(100 + i, "POST /api/orders", 50, {
        attributes: { "http.route": "/api/orders" },
        httpStatusCode: i < 5 ? 500 : 201,
        statusCode: i < 5 ? "error" : "unset",
      }),
    );
  }
  spans.push(
    span(200, "fetch GET https://payments.example", 9000, {
      kind: "client",
      httpStatusCode: null,
      statusCode: "error",
      attributes: { "http.client.name": "fetch" },
    }),
  );
  return spans;
}

function fixtureLogs(project: string, now: number): LogRow[] {
  const log = (minutesAgo: number, severity: string, body: string): LogRow => ({
    project,
    ts: new Date(now - minutesAgo * 60_000),
    severity,
    body,
    traceId: null,
    spanId: null,
    resource: { "service.name": "payments" },
    attributes: {},
  });
  return [
    log(10, "ERROR", "card gateway timeout"),
    log(5, "ERROR", "card gateway timeout"),
    log(1, "ERROR", "card gateway timeout"),
    log(3, "ERROR", "failed to refresh feature flags"),
    log(2, "WARN", "slow query"),
  ];
}

/** Memory utilization on 3 hosts, told apart only by resource host.name, plus one histogram with buckets. */
function fixtureMetrics(project: string, now: number): MetricPointRow[] {
  const rows: MetricPointRow[] = [];
  const final: Record<string, number> = { "host-a": 0.41, "host-b": 0.93, "host-c": 0.56 };
  for (const [host, value] of Object.entries(final)) {
    for (const minutesAgo of [10, 5, 1]) {
      rows.push({
        project,
        metricName: "system.memory.utilization",
        ts: new Date(now - minutesAgo * 60_000),
        kind: "gauge",
        value: minutesAgo === 1 ? value : value - 0.1,
        attributes: { state: "used" },
        resource: { "host.name": host, "service.name": "hostmetrics" },
      });
    }
  }
  const t = String(BigInt(now - 60_000) * 1_000_000n);
  rows.push(
    ...mapOtlpMetricsToRows(project, {
      resourceMetrics: [
        {
          resource: { attributes: [{ key: "service.name", value: { stringValue: "shop-api" } }] },
          scopeMetrics: [
            {
              metrics: [
                {
                  name: "http.server.request.duration",
                  histogram: {
                    dataPoints: [
                      { timeUnixNano: t, count: "10", sum: 2.5, bucketCounts: ["2", "5", "3"], explicitBounds: [0.1, 0.5] },
                    ],
                  },
                },
              ],
            },
          ],
        },
      ],
    }),
  );
  return rows;
}

describe.skipIf(!DATABASE_URL)("tool answers on a fixed data set (Postgres)", () => {
  let pool: Pool;
  const project = `contract-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const since = (minutes: number) => new Date(Date.now() - minutes * 60_000);

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL });
    await runMigrations(pool);
    await createProject(pool, project, `token-${project}`);
    const now = Date.now();
    await insertSpans(pool, fixtureSpans(project, now));
    await insertLogs(pool, fixtureLogs(project, now));
    await insertMetricPoints(pool, fixtureMetrics(project, now));
  });

  afterAll(async () => {
    await pool.end();
  });

  test("service_health gives exact percentiles and errors per route, without outbound calls", async () => {
    const health = await serviceHealth(pool, { project, windowMinutes: 60 });
    expect(health.routes.map((r) => r.route)).toEqual(["/api/search", "/api/orders"]);
    const search = health.routes[0]!;
    expect(search.service).toBe("shop-api");
    expect(search.requests).toBe(100);
    expect(search.errors).toBe(0);
    expect(search.p50Ms).toBeCloseTo(50.5, 6);
    expect(search.p95Ms).toBeCloseTo(95.05, 6);
    expect(search.p99Ms).toBeCloseTo(99.01, 6);
    expect(search.maxMs).toBe(100);
    expect(health.routes[1]).toMatchObject({ route: "/api/orders", requests: 20, errors: 5 });
  });

  test("service_health filters by service and limits routes", async () => {
    expect((await serviceHealth(pool, { project, windowMinutes: 60, service: "nope" })).routes).toEqual([]);
    expect((await serviceHealth(pool, { project, windowMinutes: 60, limit: 1 })).routes).toHaveLength(1);
  });

  test("error_summary gives first and last seen per message", async () => {
    const summary = await errorSummary(pool, { project, windowMinutes: 60 });
    expect(summary.errorLogCount).toBe(4);
    expect(summary.errorSpanCount).toBe(5);
    const top = summary.topMessages[0]!;
    expect(top.body).toBe("card gateway timeout");
    expect(top.count).toBe(3);
    expect(Date.now() - new Date(top.firstSeen).getTime()).toBeGreaterThan(9 * 60_000);
    expect(Date.now() - new Date(top.lastSeen).getTime()).toBeLessThan(2 * 60_000);
  });

  test("query_metrics without step keeps the resource, so the host is known", async () => {
    const res = await queryMetrics(pool, { project, metricName: "system.memory.utilization", since: since(2) });
    expect(res.points).toHaveLength(3);
    const top = [...res.points].sort((a, b) => b.value - a.value)[0]!;
    expect(top.resource["host.name"]).toBe("host-b");
    expect(top.value).toBeCloseTo(0.93, 6);
  });

  test("histogram buckets are stored as cumulative counts per le", async () => {
    const res = await queryMetrics(pool, { project, metricName: "http.server.request.duration.bucket", since: since(60) });
    const byLe = Object.fromEntries(res.points.map((p) => [String(p.attributes.le), p.value]));
    expect(byLe).toEqual({ "0.1": 2, "0.5": 7, "+Inf": 10 });
  });
});
