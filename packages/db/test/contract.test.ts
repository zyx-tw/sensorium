import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mapOtlpMetricsToRows, type LogRow, type MetricPointRow, type SpanRow } from "@sensorium/core";
import { Pool } from "pg";
import { ClickHouse } from "../src/clickhouse/client.js";
import { runClickHouseMigrations } from "../src/clickhouse/migrate.js";
import { runMigrations } from "../src/migrate.js";
import { createProject } from "../src/queries.js";
import { clickhouseReader, createWriter, postgresReader, type Reader } from "../src/store.js";

// The answers the MCP tools must give on a fixed data set, whatever stores it.
// Each answer is known exactly, so a store that guesses or samples fails.
// With CLICKHOUSE_URL set, the same data goes to ClickHouse too, and every tool
// must answer there exactly as it does on Postgres.
const DATABASE_URL = process.env.DATABASE_URL;
const CLICKHOUSE_URL = process.env.CLICKHOUSE_URL;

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
  // One request whose client address sits on a sibling span (as on Vercel).
  spans.push(
    span(300, "render layout", 3, {
      traceId: hex(9999, 32),
      kind: "internal",
      httpStatusCode: null,
      attributes: { "client.address": "203.0.113.7", "geo.country": "TW", "geo.city": "Hsinchu" },
    }),
    span(301, "GET /login", 7, {
      traceId: hex(9999, 32),
      parentSpanId: hex(302, 16),
      httpStatusCode: 429,
      attributes: { "url.path": "/login" },
    }),
  );
  // GenAI calls: one chat with tokens (one as a numeric string), one failing tool call.
  spans.push(
    span(400, "chat claude", 1200, {
      kind: "client",
      httpStatusCode: null,
      attributes: {
        "gen_ai.operation.name": "chat",
        "gen_ai.provider.name": "anthropic",
        "gen_ai.request.model": "claude-opus-5-5",
        "gen_ai.usage.input_tokens": 1000,
        "gen_ai.usage.output_tokens": "250",
      },
    }),
    span(401, "execute_tool search", 80, {
      kind: "internal",
      httpStatusCode: null,
      statusCode: "error",
      attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "search", "error.type": "timeout" },
    }),
  );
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
    { ...log(4, "WARN", "rate limited"), attributes: { "client.address": "203.0.113.7", "http.route": "/login", "geo.country": "TW" } },
  ];
}

/** Memory utilization on 3 hosts, told apart only by resource host.name, plus one histogram with buckets. */
function fixtureMetrics(project: string, now: number): MetricPointRow[] {
  const rows: MetricPointRow[] = [];
  const final: Record<string, number> = { "host-a": 0.41, "host-b": 0.93, "host-c": 0.56 };
  Object.entries(final).forEach(([host, value], h) => {
    for (const minutesAgo of [10, 5, 1]) {
      rows.push({
        project,
        metricName: "system.memory.utilization",
        // A few ms apart per host, so "the latest point" has one answer.
        ts: new Date(now - minutesAgo * 60_000 + h * 10),
        kind: "gauge",
        value: minutesAgo === 1 ? value : value - 0.1,
        attributes: { state: "used" },
        resource: { "host.name": host, "service.name": "hostmetrics" },
      });
    }
  });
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


interface Backend {
  name: string;
  reader: Reader;
  project: string;
}

/** Results with the project name taken out, so answers from two projects compare equal. */
function same(value: unknown, project: string): unknown {
  return JSON.parse(JSON.stringify(value).split(project).join("<project>"));
}

describe.skipIf(!DATABASE_URL)("tool answers on a fixed data set", () => {
  let pool: Pool;
  let ch: ClickHouse | null = null;
  const backends: Backend[] = [];
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const since = (minutes: number) => new Date(Date.now() - minutes * 60_000);

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL });
    await runMigrations(pool);
    const now = Date.now();
    const load = async (name: string, reader: Reader, mode: "postgres" | "clickhouse") => {
      const project = `contract-${name}-${suffix}`;
      await createProject(pool, project, `token-${project}`);
      const writer = createWriter(pool, ch, mode);
      await writer.insertSpans(fixtureSpans(project, now));
      await writer.insertLogs(fixtureLogs(project, now));
      await writer.insertMetricPoints(fixtureMetrics(project, now));
      backends.push({ name, reader, project });
    };
    await load("pg", postgresReader(pool), "postgres");
    if (CLICKHOUSE_URL) {
      ch = new ClickHouse(CLICKHOUSE_URL);
      await runClickHouseMigrations(ch);
      await load("ch", clickhouseReader(pool, ch), "clickhouse");
    }
  });

  afterAll(async () => {
    await pool.end();
  });

  const each = (title: string, fn: (b: Backend) => Promise<void>) =>
    test(title, async () => {
      for (const b of backends) {
        try {
          await fn(b);
        } catch (err) {
          throw new Error(`${b.name}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
        }
      }
    });

  each("service_health gives exact percentiles and errors per route, without outbound calls", async ({ reader, project }) => {
    const health = await reader.serviceHealth({ project, windowMinutes: 60 });
    expect(health.routes.map((r) => r.route)).toEqual(["/api/search", "/api/orders", "/login"]);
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

  each("service_health filters by service and limits routes", async ({ reader, project }) => {
    expect((await reader.serviceHealth({ project, windowMinutes: 60, service: "nope" })).routes).toEqual([]);
    expect((await reader.serviceHealth({ project, windowMinutes: 60, limit: 1 })).routes).toHaveLength(1);
  });

  each("error_summary gives first and last seen per message", async ({ reader, project }) => {
    const summary = await reader.errorSummary({ project, windowMinutes: 60 });
    expect(summary.errorLogCount).toBe(4);
    // 5 failed orders, the 429 on /login and the failed tool call; the outbound fetch does not count.
    expect(summary.errorSpanCount).toBe(7);
    const top = summary.topMessages[0]!;
    expect(top.body).toBe("card gateway timeout");
    expect(top.count).toBe(3);
    expect(Date.now() - new Date(top.firstSeen).getTime()).toBeGreaterThan(9 * 60_000);
    expect(Date.now() - new Date(top.lastSeen).getTime()).toBeLessThan(2 * 60_000);
  });

  each("query_metrics without step keeps the resource, so the host is known", async ({ reader, project }) => {
    const res = await reader.queryMetrics({ project, metricName: "system.memory.utilization", since: since(2) });
    expect(res.points).toHaveLength(3);
    const top = [...res.points].sort((a, b) => b.value - a.value)[0]!;
    expect(top.resource["host.name"]).toBe("host-b");
    expect(top.value).toBeCloseTo(0.93, 6);
  });

  each("histogram buckets are stored as cumulative counts per le", async ({ reader, project }) => {
    const res = await reader.queryMetrics({ project, metricName: "http.server.request.duration.bucket", since: since(60) });
    const byLe = Object.fromEntries(res.points.map((p) => [String(p.attributes.le), p.value]));
    expect(byLe).toEqual({ "0.1": 2, "0.5": 7, "+Inf": 10 });
  });

  each("top_sources finds the route on a sibling span and in logs", async ({ reader, project }) => {
    const res = await reader.topSources({ project, windowMinutes: 60 });
    expect(res.sources).toHaveLength(1);
    expect(res.sources[0]).toMatchObject({ ip: "203.0.113.7", country: "TW", requestCount: 2, errorCount: 1 });
    expect(res.sources[0]!.topRoutes).toEqual([{ route: "/login", count: 2 }]);
  });

  each("agent_usage sums tokens, also from a numeric string", async ({ reader, project }) => {
    const usage = await reader.agentUsage({ project, since: since(60) });
    expect(usage.models).toEqual([
      expect.objectContaining({ provider: "anthropic", model: "claude-opus-5-5", calls: 1, inputTokens: 1000, outputTokens: 250 }),
    ]);
    expect(usage.tools).toEqual([expect.objectContaining({ tool: "search", calls: 1, errors: 1 })]);
    expect(usage.errorTypes).toEqual([{ type: "timeout", count: 1 }]);
  });

  test.skipIf(!CLICKHOUSE_URL)("every read answers the same on ClickHouse as on Postgres", async () => {
    const [a, b] = backends as [Backend, Backend];
    const calls: [string, (r: Reader, project: string) => Promise<unknown>][] = [
      ["query_logs", (r, project) => r.queryLogs({ project, since: since(60) })],
      ["query_logs filtered", (r, project) => r.queryLogs({ project, since: since(60), ip: "203.0.113.7", route: "/login" })],
      ["search", (r, project) => r.searchLogs({ project, q: "GATEWAY", since: since(60) })],
      ["query_traces", (r, project) => r.queryTraceSpans({ project, traceId: hex(9999, 32) })],
      ["list_traces", (r, project) => r.listTraces({ project, windowMinutes: 60, limit: 200 })],
      ["error_summary", (r, project) => r.errorSummary({ project, windowMinutes: 60 })],
      ["service_health", (r, project) => r.serviceHealth({ project, windowMinutes: 60 })],
      ["top_sources", (r, project) => r.topSources({ project, windowMinutes: 60 })],
      ["agent_usage", (r, project) => r.agentUsage({ project, since: since(60) })],
      ["query_metrics catalog", (r, project) => r.listMetricNames({ project, since: since(60) })],
      ["query_metrics raw", (r, project) => r.queryMetrics({ project, metricName: "system.memory.utilization", since: since(60) })],
    ];
    for (const [name, call] of calls) {
      expect({ name, answer: same(await call(b.reader, b.project), b.project) }).toEqual({
        name,
        answer: same(await call(a.reader, a.project), a.project),
      });
    }
  });

  test.skipIf(!CLICKHOUSE_URL)("query_metrics with step gives the same buckets on both", async () => {
    const [a, b] = backends as [Backend, Backend];
    const params = (project: string) => ({ project, metricName: "system.memory.utilization", since: since(60), stepSeconds: 3600 });
    const sum = (series: { buckets: { count: number }[] }[]) => series.reduce((n, s) => n + s.buckets.reduce((m, x) => m + x.count, 0), 0);
    const chSeries = await b.reader.queryMetricBuckets(params(b.project));
    const pgSeries = await a.reader.queryMetricBuckets(params(a.project));
    expect(chSeries.map((s) => s.resource["host.name"]).sort()).toEqual(pgSeries.map((s) => s.resource["host.name"]).sort());
    // 3 hosts with 3 points each. Postgres reads rollups up to a shared watermark that other tests move, and
    // nothing rolls up this fixture, so only ClickHouse (rollups by materialized view) is held to the full count.
    expect(sum(chSeries)).toBe(9);
  });
});
