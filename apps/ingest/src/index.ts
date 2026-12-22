import { ClickHouse, createWriter, getPool, storeConfigFromEnv } from "@sensorium/db";
import { parseMetricDrop } from "./metric-drop.js";
import { createIngestApp, ingestOptionsFromEnv } from "./server.js";
import { drain } from "./shutdown.js";

const port = Number(process.env.PORT ?? 8787);
// A database that hangs (recovery, a full disk, a paused host) must still answer the
// exporter within its own timeout, so the export fails with a retryable 503.
const pool = getPool({ connectionTimeoutMillis: 5_000, query_timeout: 8_000 });
const limits = ingestOptionsFromEnv();
const store = storeConfigFromEnv();
const app = createIngestApp(pool, {
  // Inside the exporter's own timeout, like the Postgres pool above: a ClickHouse that
  // hangs must not hold every in-flight slot while the export waits.
  writer: createWriter(pool, store.clickhouseUrl ? new ClickHouse(store.clickhouseUrl, { timeoutMs: 5_000 }) : null, store.write),
  landing: process.env.SENSORIUM_LANDING === "1",
  dropMetric: parseMetricDrop(process.env.SENSORIUM_METRIC_DROP),
  ...limits,
});

// A gzip body is checked against the cap again after decompression (server.ts).
const server = Bun.serve({ port, fetch: app.fetch, maxRequestBodySize: limits.maxBodyBytes });

console.log(`sensorium ingest listening on :${port} (writes to ${store.write})`);

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log(`sensorium ingest got ${signal}, finishing ${server.pendingRequests} exports`);
  const left = await drain(server);
  if (left > 0) console.error(`ingest: stopped with ${left} exports unfinished`);
  process.exit(left > 0 ? 1 : 0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
