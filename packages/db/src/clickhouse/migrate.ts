import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { retentionConfigFromEnv, type RetentionConfig } from "../retention.js";
import type { ClickHouse } from "./client.js";

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "clickhouse");

/** One statement per request: ClickHouse's HTTP interface runs one at a time. */
export function splitStatements(sql: string): string[] {
  return sql
    .split(/;\s*$/m)
    .map((s) =>
      s
        .split("\n")
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n")
        .trim(),
    )
    .filter((s) => s.length > 0);
}

/** Each table's TTL expression, from the same retention settings as Postgres. */
export function ttlExpressions(config: RetentionConfig): Record<string, string> {
  return {
    metric_samples: `toDateTime(ts) + toIntervalDay(${config.metricDays})`,
    metric_rollups: `bucket + toIntervalDay(${config.rollupDays})`,
    spans: `toDateTime(start_ts) + toIntervalDay(${config.spanDays})`,
    logs: `toDateTime(ts) + toIntervalDay(${config.logDays})`,
  };
}

/**
 * Applies every clickhouse/*.sql file not yet recorded, then sets the TTLs.
 * Files use "create ... if not exists", so a run that died halfway is safe to repeat.
 */
export async function runClickHouseMigrations(
  ch: ClickHouse,
  config: RetentionConfig = retentionConfigFromEnv(),
): Promise<{ applied: string[]; skipped: string[] }> {
  await ch.exec(
    "create table if not exists schema_migrations (filename String, applied_at DateTime64(3, 'UTC') default now64(3)) engine = ReplacingMergeTree order by filename",
  );
  const done = new Set((await ch.query<{ filename: string }>("select filename from schema_migrations final")).map((r) => r.filename));
  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
  const applied: string[] = [];
  const skipped: string[] = [];
  for (const file of files) {
    if (done.has(file)) {
      skipped.push(file);
      continue;
    }
    for (const statement of splitStatements(await readFile(path.join(MIGRATIONS_DIR, file), "utf8"))) {
      await ch.exec(statement);
    }
    await ch.insert("schema_migrations", [{ filename: file }]);
    applied.push(file);
  }
  // A TTL change is a mutation over every part, so it runs only when the days changed.
  const tables = await ch.query<{ name: string; engine_full: string }>(
    "select name, engine_full from system.tables where database = currentDatabase()",
  );
  for (const [table, ttl] of Object.entries(ttlExpressions(config))) {
    const current = tables.find((t) => t.name === table)?.engine_full ?? "";
    if (current.includes(`TTL ${ttl} `) || current.endsWith(`TTL ${ttl}`)) continue;
    await ch.exec(`alter table ${table} modify ttl ${ttl}`);
  }
  return { applied, skipped };
}
