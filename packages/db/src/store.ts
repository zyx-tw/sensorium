import type { LogRow, MetricPointRow, SpanRow } from "@sensorium/core";
import type { Pool } from "pg";
import { agentUsage, type AgentUsage, type AgentUsageParams } from "./agent-usage.js";
import { ClickHouse } from "./clickhouse/client.js";
import * as chr from "./clickhouse/read.js";
import { chInsertLogs, chInsertMetricPoints, chInsertSpans } from "./clickhouse/write.js";
import { insertMetricPoints, queryMetricBuckets, type MetricBucketParams, type MetricBucketSeries } from "./metrics.js";
import * as pg from "./queries.js";

/**
 * Where telemetry is written and read. Postgres always holds projects, tokens and
 * the metric series dictionary; metrics, spans and logs go to Postgres, ClickHouse
 * or both, chosen by environment:
 *
 *   CLICKHOUSE_URL      http://user:password@host:8123/database
 *   SENSORIUM_WRITE     postgres (default) | both | clickhouse
 *   SENSORIUM_READ      postgres (default) | clickhouse
 *
 * "both" is for a move: Postgres stays the source of truth, and a failed ClickHouse
 * write is logged, not returned to the producer, so a retry never doubles Postgres rows.
 */

export type WriteMode = "postgres" | "both" | "clickhouse";
export type ReadMode = "postgres" | "clickhouse";

export interface StoreConfig {
  clickhouseUrl?: string;
  write: WriteMode;
  read: ReadMode;
}

export function storeConfigFromEnv(env: NodeJS.ProcessEnv = process.env): StoreConfig {
  const write = env.SENSORIUM_WRITE || "postgres";
  const read = env.SENSORIUM_READ || "postgres";
  if (write !== "postgres" && write !== "both" && write !== "clickhouse") {
    throw new Error(`SENSORIUM_WRITE must be postgres, both or clickhouse, got ${JSON.stringify(write)}`);
  }
  if (read !== "postgres" && read !== "clickhouse") {
    throw new Error(`SENSORIUM_READ must be postgres or clickhouse, got ${JSON.stringify(read)}`);
  }
  const clickhouseUrl = env.CLICKHOUSE_URL || undefined;
  if ((write !== "postgres" || read !== "postgres") && !clickhouseUrl) {
    throw new Error("CLICKHOUSE_URL is required when SENSORIUM_WRITE or SENSORIUM_READ uses clickhouse");
  }
  return { clickhouseUrl, write, read };
}

export function clickhouseFromConfig(config: StoreConfig): ClickHouse | null {
  return config.clickhouseUrl ? new ClickHouse(config.clickhouseUrl) : null;
}

export interface Writer {
  insertLogs(rows: LogRow[]): Promise<number>;
  insertSpans(rows: SpanRow[]): Promise<number>;
  insertMetricPoints(rows: MetricPointRow[]): Promise<number>;
  /** True when every store this writer needs answers. */
  ready(): Promise<boolean>;
}

export function createWriter(
  pool: Pool,
  ch: ClickHouse | null,
  mode: WriteMode,
  onSecondaryError: (signal: string, err: unknown) => void = (signal, err) =>
    console.error(`ingest: clickhouse ${signal} write failed: ${err instanceof Error ? err.message : String(err)}`),
): Writer {
  if (mode !== "postgres" && !ch) throw new Error("a ClickHouse client is needed to write to ClickHouse");
  const both = <T>(signal: string, toPg: (rows: T[]) => Promise<number>, toCh: (rows: T[]) => Promise<number>) => {
    if (mode === "postgres") return toPg;
    if (mode === "clickhouse") return toCh;
    return async (rows: T[]) => {
      const n = await toPg(rows);
      await toCh(rows).catch((err: unknown) => onSecondaryError(signal, err));
      return n;
    };
  };
  return {
    insertLogs: both("logs", (r) => pg.insertLogs(pool, r), (r) => chInsertLogs(ch!, r)),
    insertSpans: both("spans", (r) => pg.insertSpans(pool, r), (r) => chInsertSpans(ch!, r)),
    insertMetricPoints: both("metrics", (r) => insertMetricPoints(pool, r), (r) => chInsertMetricPoints(ch!, pool, r)),
    // In "both", ClickHouse being down must not stop Postgres ingest.
    ready: async () => (await pg.databaseReady(pool)) && (mode !== "clickhouse" || (await ch!.ping())),
  };
}

/** The reads behind the MCP tools; each store answers with the same shapes. */
export interface Reader {
  listProjects(): Promise<pg.ProjectSummary[]>;
  storageStats(): Promise<pg.StorageStats>;
  queryLogs(params: pg.QueryLogsParams): Promise<LogRow[]>;
  searchLogs(params: { project: string; q: string; since: Date; limit?: number }): Promise<LogRow[]>;
  queryTraceSpans(params: { project: string; traceId: string }): Promise<SpanRow[]>;
  listTraces(params: { project: string; windowMinutes: number; limit?: number }): Promise<pg.ListTracesResult>;
  errorSummary(params: { project: string; windowMinutes: number }): Promise<pg.ErrorSummary>;
  serviceHealth(params: { project: string; windowMinutes: number; service?: string; limit?: number }): Promise<pg.ServiceHealth>;
  topSources(params: { project: string; windowMinutes: number; limit?: number }): Promise<pg.TopSourcesResult>;
  listMetricNames(params: pg.MetricWindowParams): Promise<pg.MetricCatalogEntry[]>;
  queryMetrics(params: pg.QueryMetricsParams): Promise<pg.MetricSeriesResult>;
  queryMetricBuckets(params: MetricBucketParams): Promise<MetricBucketSeries[]>;
  agentUsage(params: AgentUsageParams): Promise<AgentUsage>;
  ready(): Promise<boolean>;
}

export function postgresReader(pool: Pool): Reader {
  return {
    listProjects: () => pg.listProjects(pool),
    storageStats: () => pg.storageStats(pool),
    queryLogs: (p) => pg.queryLogs(pool, p),
    searchLogs: (p) => pg.searchLogs(pool, p),
    queryTraceSpans: (p) => pg.queryTraceSpans(pool, p),
    listTraces: (p) => pg.listTraces(pool, p),
    errorSummary: (p) => pg.errorSummary(pool, p),
    serviceHealth: (p) => pg.serviceHealth(pool, p),
    topSources: (p) => pg.topSources(pool, p),
    listMetricNames: (p) => pg.listMetricNames(pool, p),
    queryMetrics: (p) => pg.queryMetrics(pool, p),
    queryMetricBuckets: (p) => queryMetricBuckets(pool, p),
    agentUsage: (p) => agentUsage(pool, p),
    ready: () => pg.databaseReady(pool),
  };
}

export function clickhouseReader(pool: Pool, ch: ClickHouse): Reader {
  return {
    listProjects: () => pg.listProjects(pool),
    storageStats: () => chr.chStorageStats(ch, pool),
    queryLogs: (p) => chr.chQueryLogs(ch, p),
    searchLogs: (p) => chr.chSearchLogs(ch, p),
    queryTraceSpans: (p) => chr.chQueryTraceSpans(ch, p),
    listTraces: (p) => chr.chListTraces(ch, p),
    errorSummary: (p) => chr.chErrorSummary(ch, p),
    serviceHealth: (p) => chr.chServiceHealth(ch, p),
    topSources: (p) => chr.chTopSources(ch, p),
    listMetricNames: (p) => chr.chListMetricNames(ch, p),
    queryMetrics: (p) => chr.chQueryMetrics(ch, p),
    queryMetricBuckets: (p) => chr.chQueryMetricBuckets(ch, p),
    agentUsage: (p) => chr.chAgentUsage(ch, p),
    ready: async () => (await pg.databaseReady(pool)) && (await ch.ping()),
  };
}

export function createReader(pool: Pool, ch: ClickHouse | null, mode: ReadMode): Reader {
  if (mode === "postgres") return postgresReader(pool);
  if (!ch) throw new Error("a ClickHouse client is needed to read from ClickHouse");
  return clickhouseReader(pool, ch);
}
