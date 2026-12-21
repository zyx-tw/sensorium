#!/usr/bin/env bun
import { randomBytes } from "node:crypto";
import { parseRegisterArgs, REGISTER_USAGE } from "./cli-args.js";
import { closePool, getPool } from "./client.js";
import { runMigrations } from "./migrate.js";
import { createProject } from "./queries.js";
import { retentionConfigFromEnv, runRetention, utcDay } from "./retention.js";
import { backfillDay, backfillRollupDay, backfillSeries, ceilToBucket, compareDays, floorToBucket, pgDays, SIGNALS, type Signal } from "./clickhouse/backfill.js";
import { ClickHouse } from "./clickhouse/client.js";
import { runClickHouseMigrations } from "./clickhouse/migrate.js";

const USAGE = `usage: cli.ts <command>
  migrate                         Postgres, and ClickHouse when CLICKHOUSE_URL is set
  register-project <name>
  retention
  backfill --before <ISO time> [--from <ISO time>] [--signals metrics,spans,logs] [--rollups]
                                  copy history before the time dual-write started into ClickHouse;
                                  with --from, copy only that window again (rows ClickHouse missed)
  compare [--days N]              rows per day and signal in Postgres and ClickHouse`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function clickhouse(): ClickHouse {
  const url = process.env.CLICKHOUSE_URL;
  if (!url) throw new Error("CLICKHOUSE_URL is not set");
  return new ClickHouse(url, { timeoutMs: 600_000 });
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  // Arguments are checked first, so --help and a typo work without a database.
  const register = command === "register-project" ? parseRegisterArgs(args) : null;
  if (register?.kind === "help") {
    console.log(REGISTER_USAGE);
    return;
  }
  if (register?.kind === "error") {
    console.error(`${register.message}\n${REGISTER_USAGE}`);
    process.exitCode = 1;
    return;
  }
  const pool = getPool();
  try {
    if (command === "migrate") {
      const { applied, skipped } = await runMigrations(pool);
      console.log(`applied: ${applied.length ? applied.join(", ") : "(none)"}`);
      console.log(`already applied: ${skipped.length}`);
      if (process.env.CLICKHOUSE_URL) {
        const ch = await runClickHouseMigrations(clickhouse());
        console.log(`clickhouse applied: ${ch.applied.length ? ch.applied.join(", ") : "(none)"}`);
      }
    } else if (register?.kind === "register") {
      const { name } = register;
      const token = `sk_${randomBytes(24).toString("hex")}`;
      await createProject(pool, name, token);
      console.log(`project "${name}" registered.`);
      console.log(
        `ingest token (shown once, only the sha256 hash is stored): ${token}`,
      );
    } else if (command === "retention") {
      const config = retentionConfigFromEnv();
      const report = await runRetention(pool, config);
      console.log(
        `retention: keep metrics ${config.metricDays}d, rollups ${config.rollupDays}d, spans ${config.spanDays}d, logs ${config.logDays}d`,
      );
      console.log(`rollups: ${report.rollup.buckets} buckets, complete until ${report.rollup.until.toISOString()}`);
      for (const [table, r] of Object.entries(report.tables)) {
        console.log(
          `${table}: created ${r.partitionsCreated.length}, dropped ${r.partitionsDropped.join(", ") || "(none)"}` +
            (r.defaultRowsRescued > 0 ? `, rescued ${r.defaultRowsRescued} rows from the default partition` : ""),
        );
      }
    } else if (command === "backfill") {
      const raw = flag(args, "--before");
      if (!raw || Number.isNaN(Date.parse(raw))) throw new Error(`backfill needs --before <ISO time>\n${USAGE}`);
      const before = ceilToBucket(new Date(raw));
      const rawFrom = flag(args, "--from");
      if (rawFrom !== undefined && Number.isNaN(Date.parse(rawFrom))) throw new Error(`--from needs an ISO time\n${USAGE}`);
      const from = rawFrom === undefined ? undefined : floorToBucket(new Date(rawFrom));
      if (from && from >= before) throw new Error("--from must be before --before");
      if (from && args.includes("--rollups")) throw new Error("--rollups copies whole days; leave out --from");
      const signals = (flag(args, "--signals") ?? SIGNALS.join(",")).split(",") as Signal[];
      const ch = clickhouse();
      console.log(`backfill ${from ? `from ${from.toISOString()} ` : ""}before ${before.toISOString()}: ${signals.join(", ")}`);
      if (signals.includes("metrics")) console.log(`metric_series: ${await backfillSeries(ch, pool)} rows`);
      for (const signal of signals) {
        if (!SIGNALS.includes(signal)) throw new Error(`unknown signal ${signal}`);
        for (const day of await pgDays(pool, signal)) {
          if (day >= before || (from && utcDay(day, 1) <= from)) continue;
          const t0 = Date.now();
          const n = await backfillDay(ch, pool, signal, day, before, from);
          console.log(`${signal} ${day.toISOString().slice(0, 10)}: ${n} rows in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
        }
      }
      if (args.includes("--rollups")) {
        // Only the days whose raw samples Postgres no longer keeps.
        const sampleDays = new Set((await pgDays(pool, "metrics")).map((d) => d.getTime()));
        const { rows } = await pool.query<{ relname: string }>(
          "select c.relname from pg_inherits i join pg_class c on c.oid = i.inhrelid where i.inhparent = 'metric_rollups'::regclass and c.relname ~ '_[0-9]{8}$' order by 1",
        );
        for (const { relname } of rows) {
          const d = relname.slice(-8);
          const day = new Date(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T00:00:00Z`);
          if (sampleDays.has(day.getTime()) || day >= before) continue;
          console.log(`rollups ${d}: ${await backfillRollupDay(ch, pool, day)} rows`);
        }
      }
    } else if (command === "compare") {
      const days = Number(flag(args, "--days") ?? "7");
      const list = Array.from({ length: days }, (_, i) => utcDay(new Date(), i - days + 1));
      // The last minute is still arriving in both stores; leave it out.
      const rows = await compareDays(clickhouse(), pool, list, new Date(Date.now() - 60_000));
      let mismatches = 0;
      for (const r of rows) {
        const same = r.postgres === r.clickhouse;
        if (!same) mismatches++;
        console.log(`${r.day} ${r.signal.padEnd(7)} postgres ${String(r.postgres).padStart(11)} clickhouse ${String(r.clickhouse).padStart(11)} ${same ? "same" : `diff ${r.clickhouse - r.postgres}`}`);
      }
      if (mismatches > 0) process.exitCode = 2;
    } else {
      console.error(USAGE);
      process.exitCode = 1;
    }
  } finally {
    await closePool();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
