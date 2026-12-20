-- ClickHouse storage for metrics, spans and logs (#61). Postgres keeps projects,
-- token hashes and the metric series dictionary; series ids here are its ids.
--
-- Every table is partitioned by UTC day and expires whole parts by TTL; the
-- migrate command sets each TTL from SENSORIUM_RETENTION_*_DAYS. Attributes and
-- resources are JSON text, so they read back exactly as stored (a key such as
-- client.address stays one key). Statements end with a semicolon at a line end.

create table if not exists metric_series (
  project LowCardinality(String),
  id UInt64,
  metric_name LowCardinality(String),
  kind LowCardinality(String),
  attributes String CODEC(ZSTD(3)),
  resource String CODEC(ZSTD(3)),
  created_at DateTime64(3, 'UTC') default now64(3)
) engine = ReplacingMergeTree
order by (project, metric_name, id);

create table if not exists metric_samples (
  project LowCardinality(String),
  series_id UInt64,
  ts DateTime64(3, 'UTC') CODEC(DoubleDelta, ZSTD(1)),
  value Float64 CODEC(Gorilla, ZSTD(1))
) engine = MergeTree
partition by toDate(ts)
order by (project, series_id, ts)
settings ttl_only_drop_parts = 1, materialize_ttl_recalculate_only = 1;

-- 5-minute buckets per series, kept longer than raw samples. Filled by the view
-- below as samples arrive, so a late point updates its bucket on its own.
create table if not exists metric_rollups (
  project LowCardinality(String),
  series_id UInt64,
  bucket DateTime('UTC'),
  count SimpleAggregateFunction(sum, UInt64),
  sum SimpleAggregateFunction(sum, Float64),
  min SimpleAggregateFunction(min, Float64),
  max SimpleAggregateFunction(max, Float64),
  last AggregateFunction(argMax, Float64, DateTime64(3, 'UTC'))
) engine = AggregatingMergeTree
partition by toDate(bucket)
order by (project, series_id, bucket)
settings ttl_only_drop_parts = 1, materialize_ttl_recalculate_only = 1;

create materialized view if not exists metric_rollups_mv to metric_rollups as
select project, series_id, toStartOfInterval(ts, interval 5 minute) as bucket,
       count() as count, sum(value) as sum, min(value) as min, max(value) as max,
       argMaxState(value, ts) as last
  from metric_samples
 group by project, series_id, bucket;

-- ingested_at is when ingest wrote the row: a reader that polls for new rows
-- (golem) pages on it, since a late export can carry an old start time.
create table if not exists spans (
  project LowCardinality(String),
  trace_id String,
  span_id String,
  parent_span_id Nullable(String),
  name LowCardinality(String),
  kind LowCardinality(String),
  start_ts DateTime64(6, 'UTC') CODEC(DoubleDelta, ZSTD(1)),
  end_ts DateTime64(6, 'UTC') CODEC(DoubleDelta, ZSTD(1)),
  duration_ms Float64 CODEC(ZSTD(1)),
  status_code LowCardinality(Nullable(String)),
  http_status_code Nullable(UInt16),
  resource String CODEC(ZSTD(3)),
  attributes String CODEC(ZSTD(3)),
  ingested_at DateTime64(6, 'UTC') default now64(6) CODEC(DoubleDelta, ZSTD(1)),
  index trace_id_idx trace_id type bloom_filter(0.01) granularity 4,
  index ingested_idx ingested_at type minmax granularity 4
) engine = ReplacingMergeTree(ingested_at)
partition by toDate(start_ts)
order by (project, start_ts, trace_id, span_id)
settings ttl_only_drop_parts = 1, materialize_ttl_recalculate_only = 1;

create table if not exists logs (
  project LowCardinality(String),
  ts DateTime64(6, 'UTC') CODEC(DoubleDelta, ZSTD(1)),
  severity LowCardinality(Nullable(String)),
  body Nullable(String) CODEC(ZSTD(3)),
  trace_id Nullable(String),
  span_id Nullable(String),
  resource String CODEC(ZSTD(3)),
  attributes String CODEC(ZSTD(3)),
  ingested_at DateTime64(6, 'UTC') default now64(6) CODEC(DoubleDelta, ZSTD(1)),
  index ingested_idx ingested_at type minmax granularity 4
) engine = MergeTree
partition by toDate(ts)
order by (project, ts)
settings ttl_only_drop_parts = 1, materialize_ttl_recalculate_only = 1;
