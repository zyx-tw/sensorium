import { describe, expect, test } from "bun:test";
import {
  buildSpanTree,
  cumulativeBuckets,
  isErrorSpan,
  isInboundSpan,
  isOutboundSpan,
  mapOtlpLogsToRows,
  mapOtlpMetricsToRows,
  mapOtlpTracesToRows,
  type OtlpLogsPayload,
  type OtlpMetricsPayload,
  type OtlpTracesPayload,
} from "../src/index.js";

// Real-shape OTLP/HTTP JSON payloads (as emitted by @opentelemetry/exporter-*-otlp-http),
// trimmed to the fields ingest reads.

const LOG_PAYLOAD: OtlpLogsPayload = {
  resourceLogs: [
    {
      resource: {
        attributes: [
          { key: "service.namespace", value: { stringValue: "ai-winlab" } },
          { key: "service.name", value: { stringValue: "api" } },
        ],
      },
      scopeLogs: [
        {
          logRecords: [
            {
              timeUnixNano: "1712345678901234000",
              severityText: "ERROR",
              severityNumber: 17,
              body: { stringValue: "failed to reach upstream" },
              attributes: [{ key: "http.method", value: { stringValue: "GET" } }],
              traceId: "5b8aa5a2d2c872e8321cf37308d69df2",
              spanId: "051581bf3cb55c13",
            },
          ],
        },
      ],
    },
  ],
};

const TRACE_PAYLOAD: OtlpTracesPayload = {
  resourceSpans: [
    {
      resource: {
        attributes: [{ key: "service.namespace", value: { stringValue: "ai-winlab" } }],
      },
      scopeSpans: [
        {
          spans: [
            {
              traceId: "5b8aa5a2d2c872e8321cf37308d69df2",
              spanId: "051581bf3cb55c13",
              name: "GET /users",
              kind: 2, // server
              startTimeUnixNano: "1712345678000000000",
              endTimeUnixNano: "1712345678050000000",
              attributes: [{ key: "http.status_code", value: { intValue: "200" } }],
              status: { code: 1 }, // ok
            },
            {
              traceId: "5b8aa5a2d2c872e8321cf37308d69df2",
              spanId: "6df206e2fd0dd4e5",
              parentSpanId: "051581bf3cb55c13",
              name: "SELECT users",
              kind: 3, // client
              startTimeUnixNano: "1712345678010000000",
              endTimeUnixNano: "1712345678030000000",
              status: { code: 2, message: "boom" }, // error
            },
          ],
        },
      ],
    },
  ],
};

const METRIC_PAYLOAD: OtlpMetricsPayload = {
  resourceMetrics: [
    {
      resource: { attributes: [{ key: "service.namespace", value: { stringValue: "ai-winlab" } }] },
      scopeMetrics: [
        {
          metrics: [
            {
              name: "http.server.active_requests",
              gauge: {
                dataPoints: [{ timeUnixNano: "1712345678000000000", asInt: "3" }],
              },
            },
            {
              name: "http.server.request.count",
              sum: {
                dataPoints: [{ timeUnixNano: "1712345678000000000", asDouble: 42 }],
              },
            },
            {
              name: "http.server.duration",
              histogram: {
                dataPoints: [{ timeUnixNano: "1712345678000000000", count: "10", sum: 123.4 }],
              },
            },
          ],
        },
      ],
    },
  ],
};

describe("mapOtlpLogsToRows", () => {
  test("maps a log record, project comes from caller not resource attrs", () => {
    const rows = mapOtlpLogsToRows("ai-winlab", LOG_PAYLOAD);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.project).toBe("ai-winlab");
    expect(row.severity).toBe("ERROR");
    expect(row.body).toBe("failed to reach upstream");
    expect(row.traceId).toBe("5b8aa5a2d2c872e8321cf37308d69df2");
    expect(row.spanId).toBe("051581bf3cb55c13");
    expect(row.resource["service.name"]).toBe("api");
    expect(row.attributes["http.method"]).toBe("GET");
    // 1712345678901234000 ns -> 1712345678901 ms
    expect(row.ts.getTime()).toBe(1712345678901);
  });

  test("token-bound project overrides a differing service.namespace claim", () => {
    const rows = mapOtlpLogsToRows("other-project", LOG_PAYLOAD);
    expect(rows[0]!.project).toBe("other-project");
    expect(rows[0]!.resource["service.namespace"]).toBe("ai-winlab");
  });
});

describe("mapOtlpTracesToRows", () => {
  test("maps spans with duration, kind, status and parent linkage", () => {
    const rows = mapOtlpTracesToRows("ai-winlab", TRACE_PAYLOAD);
    expect(rows).toHaveLength(2);

    const root = rows.find((r) => r.spanId === "051581bf3cb55c13")!;
    expect(root.kind).toBe("server");
    expect(root.statusCode).toBe("ok");
    expect(root.durationMs).toBe(50);
    expect(root.parentSpanId).toBeNull();
    expect(root.attributes["http.status_code"]).toBe(200);
    expect(root.httpStatusCode).toBe(200);

    const child = rows.find((r) => r.spanId === "6df206e2fd0dd4e5")!;
    expect(child.kind).toBe("client");
    expect(child.statusCode).toBe("error");
    expect(child.parentSpanId).toBe("051581bf3cb55c13");
    expect(child.durationMs).toBe(20);
    expect(child.httpStatusCode).toBeNull();
  });

  test("outbound fetch spans never get httpStatusCode, even carrying a status attribute", () => {
    const payload: OtlpTracesPayload = {
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "5b8aa5a2d2c872e8321cf37308d69df2",
                  spanId: "bbbbbbbbbbbbbbbb",
                  name: "fetch.GET",
                  kind: 3, // client
                  startTimeUnixNano: "1712345678000000000",
                  endTimeUnixNano: "1712345678010000000",
                  attributes: [
                    { key: "http.client.name", value: { stringValue: "fetch" } },
                    { key: "operation.name", value: { stringValue: "fetch.GET" } },
                    { key: "http.host", value: { stringValue: "xyz.supabase.co" } },
                    { key: "http.status_code", value: { intValue: "500" } },
                  ],
                  status: { code: 2 }, // error — the outbound call itself failed
                },
              ],
            },
          ],
        },
      ],
    };
    const rows = mapOtlpTracesToRows("ai-winlab", payload);
    expect(rows[0]!.kind).toBe("client");
    expect(rows[0]!.attributes["http.status_code"]).toBe(500);
    expect(rows[0]!.httpStatusCode).toBeNull();
  });

  test("inbound spans without SERVER kind still get httpStatusCode via route-ish attributes", () => {
    const payload: OtlpTracesPayload = {
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "5b8aa5a2d2c872e8321cf37308d69df2",
                  spanId: "cccccccccccccccc",
                  name: "GET /api/users",
                  kind: 1, // internal — Vercel/Next.js root spans often show up this way
                  startTimeUnixNano: "1712345678000000000",
                  endTimeUnixNano: "1712345678010000000",
                  attributes: [
                    { key: "http.route", value: { stringValue: "/api/users" } },
                    { key: "http.status_code", value: { intValue: "404" } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    const rows = mapOtlpTracesToRows("ai-winlab", payload);
    expect(rows[0]!.kind).toBe("internal");
    expect(rows[0]!.httpStatusCode).toBe(404);
  });

  test("httpStatusCode prefers the current semconv attribute over the legacy one", () => {
    const payload: OtlpTracesPayload = {
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "5b8aa5a2d2c872e8321cf37308d69df2",
                  spanId: "aaaaaaaaaaaaaaaa",
                  name: "GET /missing",
                  kind: 2, // server — inbound, so httpStatusCode gets populated
                  startTimeUnixNano: "1712345678000000000",
                  endTimeUnixNano: "1712345678010000000",
                  attributes: [
                    { key: "http.response.status_code", value: { intValue: "404" } },
                    { key: "http.status_code", value: { intValue: "999" } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    const rows = mapOtlpTracesToRows("ai-winlab", payload);
    expect(rows[0]!.httpStatusCode).toBe(404);
  });

  test("buildSpanTree nests the child span under its parent", () => {
    const rows = mapOtlpTracesToRows("ai-winlab", TRACE_PAYLOAD);
    const tree = buildSpanTree(rows);
    expect(tree).toHaveLength(1);
    expect(tree[0]!.spanId).toBe("051581bf3cb55c13");
    expect(tree[0]!.children).toHaveLength(1);
    expect(tree[0]!.children[0]!.spanId).toBe("6df206e2fd0dd4e5");
  });
});

test("an empty array attribute (arrayValue without values, as protobuf decodes it) maps to []", () => {
  const payload: OtlpTracesPayload = {
    resourceSpans: [
      {
        scopeSpans: [
          {
            spans: [
              {
                traceId: "5b8efff798038103d269b633813fc60c",
                spanId: "eee19b7ec3c1b174",
                name: "agent_turn",
                startTimeUnixNano: "1544712660000000000",
                endTimeUnixNano: "1544712661000000000",
                attributes: [{ key: "lk.tools", value: { arrayValue: {} } }],
              },
            ],
          },
        ],
      },
    ],
  };
  const [row] = mapOtlpTracesToRows("stanny", payload);
  expect(row!.attributes["lk.tools"]).toEqual([]);
});

describe("mapOtlpMetricsToRows", () => {
  test("maps gauge, sum and histogram(sum) points", () => {
    const rows = mapOtlpMetricsToRows("ai-winlab", METRIC_PAYLOAD);
    // gauge, sum, and the histogram's sum plus its .count
    expect(rows).toHaveLength(4);

    const gauge = rows.find((r) => r.metricName === "http.server.active_requests")!;
    expect(gauge.kind).toBe("gauge");
    expect(gauge.value).toBe(3);

    const sum = rows.find((r) => r.metricName === "http.server.request.count")!;
    expect(sum.kind).toBe("sum");
    expect(sum.value).toBe(42);

    const histogram = rows.find((r) => r.metricName === "http.server.duration")!;
    expect(histogram.kind).toBe("histogram");
    expect(histogram.value).toBe(123.4);
  });
});

describe("isOutboundSpan / isInboundSpan", () => {
  test("http.client.name marks a span outbound regardless of kind", () => {
    const span = { kind: "internal" as const, attributes: { "http.client.name": "fetch" } };
    expect(isOutboundSpan(span)).toBe(true);
    expect(isInboundSpan(span)).toBe(false);
  });

  test("operation.name starting with 'fetch' marks a span outbound", () => {
    const span = { kind: "internal" as const, attributes: { "operation.name": "fetch.GET" } };
    expect(isOutboundSpan(span)).toBe(true);
  });

  test("kind === 'client' marks a span outbound even with no other hints", () => {
    const span = { kind: "client" as const, attributes: {} };
    expect(isOutboundSpan(span)).toBe(true);
  });

  test("kind === 'server' is inbound", () => {
    const span = { kind: "server" as const, attributes: {} };
    expect(isInboundSpan(span)).toBe(true);
  });

  test("route-ish attributes count as inbound when kind isn't SERVER", () => {
    expect(isInboundSpan({ kind: "internal" as const, attributes: { "http.route": "/x" } })).toBe(true);
    expect(isInboundSpan({ kind: "internal" as const, attributes: { "http.target": "/x" } })).toBe(true);
    expect(isInboundSpan({ kind: "internal" as const, attributes: { "url.path": "/x" } })).toBe(true);
    expect(isInboundSpan({ kind: "internal" as const, attributes: { "vercel.matched_path": "/x" } })).toBe(true);
  });

  test("no hints at all is neither outbound nor inbound", () => {
    const span = { kind: "internal" as const, attributes: {} };
    expect(isOutboundSpan(span)).toBe(false);
    expect(isInboundSpan(span)).toBe(false);
  });
});

describe("isErrorSpan", () => {
  const inbound = { kind: "server" as const, attributes: {} };

  test("OTLP status ERROR counts, regardless of HTTP status", () => {
    expect(isErrorSpan({ statusCode: "error", httpStatusCode: null, ...inbound })).toBe(true);
    expect(isErrorSpan({ statusCode: "error", httpStatusCode: 200, ...inbound })).toBe(true);
  });

  test("HTTP >= 400 counts even without an explicit OTLP error status (401/429/404 visibility)", () => {
    expect(isErrorSpan({ statusCode: null, httpStatusCode: 404, ...inbound })).toBe(true);
    expect(isErrorSpan({ statusCode: "unset", httpStatusCode: 401, ...inbound })).toBe(true);
    expect(isErrorSpan({ statusCode: "ok", httpStatusCode: 429, ...inbound })).toBe(true);
  });

  test("HTTP 200 and no OTLP error status does not count", () => {
    expect(isErrorSpan({ statusCode: "ok", httpStatusCode: 200, ...inbound })).toBe(false);
    expect(isErrorSpan({ statusCode: "unset", httpStatusCode: null, ...inbound })).toBe(false);
  });

  test("an outbound span never counts as an error, even with ERROR status or HTTP 500", () => {
    const outbound = { kind: "client" as const, attributes: { "http.client.name": "fetch" } };
    expect(isErrorSpan({ statusCode: "error", httpStatusCode: 500, ...outbound })).toBe(false);
    expect(isErrorSpan({ statusCode: null, httpStatusCode: 500, ...outbound })).toBe(false);
  });
});

describe("timestamps, severity and distributions", () => {
  const receivedAt = new Date("2026-11-27T00:00:00Z");
  const logs = (record: Record<string, unknown>) =>
    mapOtlpLogsToRows("p", { resourceLogs: [{ scopeLogs: [{ logRecords: [record as never] }] }] }, receivedAt);

  test("a log with time 0 or none uses observed time, then the receive time", () => {
    expect(logs({ timeUnixNano: "0", observedTimeUnixNano: "1764201600000000000" })[0]!.ts.toISOString()).toBe(
      "2025-11-27T00:00:00.000Z",
    );
    expect(logs({ observedTimeUnixNano: "1764201600000000000" })[0]!.ts.toISOString()).toBe("2025-11-27T00:00:00.000Z");
    expect(logs({})[0]!.ts).toEqual(receivedAt);
    expect(logs({ timeUnixNano: "0" })[0]!.ts).toEqual(receivedAt);
  });

  test("severityNumber decides the stored severity; text is kept when there is no number", () => {
    expect(logs({ severityNumber: 17, severityText: "Error" })[0]!.severity).toBe("ERROR");
    expect(logs({ severityNumber: 13, severityText: "warning" })[0]!.severity).toBe("WARN");
    expect(logs({ severityNumber: 21 })[0]!.severity).toBe("FATAL");
    expect(logs({ severityNumber: 9 })[0]!.severity).toBe("INFO");
    expect(logs({ severityText: "notice" })[0]!.severity).toBe("notice");
    expect(logs({})[0]!.severity).toBeNull();
  });

  test("a span with no start time still maps", () => {
    const rows = mapOtlpTracesToRows(
      "p",
      { resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: "a".repeat(32), spanId: "b".repeat(16), name: "x" }] }] }] },
      receivedAt,
    );
    expect(rows[0]!.startTs).toEqual(receivedAt);
    expect(rows[0]!.durationMs).toBe(0);
  });

  test("histogram, exponential histogram and summary keep sum, count, min, max and quantiles", () => {
    const t = "1764201600000000000";
    const rows = mapOtlpMetricsToRows(
      "p",
      {
        resourceMetrics: [
          {
            scopeMetrics: [
              {
                metrics: [
                  { name: "h", histogram: { dataPoints: [{ timeUnixNano: t, sum: 10, count: "4", min: 1, max: 5 }] } },
                  { name: "e", exponentialHistogram: { dataPoints: [{ timeUnixNano: t, sum: 2, count: 2 }] } },
                  {
                    name: "s",
                    summary: {
                      dataPoints: [{ timeUnixNano: t, sum: 9, count: "3", quantileValues: [{ quantile: 0.5, value: 3 }] }],
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
      receivedAt,
    );
    const by = Object.fromEntries(rows.map((r) => [`${r.metricName}:${JSON.stringify(r.attributes)}`, r]));
    expect(by["h:{}"]!.value).toBe(10);
    expect(by["h.count:{}"]!.value).toBe(4);
    expect(by["h.min:{}"]!.value).toBe(1);
    expect(by["h.max:{}"]!.value).toBe(5);
    expect(by["e:{}"]!.kind).toBe("histogram");
    expect(by["e.count:{}"]!.value).toBe(2);
    expect(by["s.count:{}"]!.value).toBe(3);
    expect(by['s.quantile:{"quantile":0.5}']!.value).toBe(3);
    expect(rows).toHaveLength(9);
  });
});

describe("cumulativeBuckets", () => {
  test("explicit buckets add up, ending at +Inf", () => {
    expect(cumulativeBuckets({ bucketCounts: ["2", 5, "3"], explicitBounds: [0.1, 0.5] })).toEqual([
      { le: 0.1, count: 2 },
      { le: 0.5, count: 7 },
      { le: "+Inf", count: 10 },
    ]);
  });

  test("exponential buckets count zero and negative values below the first positive bound", () => {
    expect(
      cumulativeBuckets({ scale: 0, zeroCount: 1, negative: { bucketCounts: [1] }, positive: { offset: 0, bucketCounts: [1, 2] } }),
    ).toEqual([
      { le: 2, count: 3 },
      { le: 4, count: 5 },
      { le: "+Inf", count: 5 },
    ]);
  });

  test("a point without buckets gives none", () => {
    expect(cumulativeBuckets({ count: 3, sum: 1 })).toEqual([]);
  });
});
