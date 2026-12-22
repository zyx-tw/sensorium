#!/usr/bin/env python3
"""Restarts ingest over and over while producers keep sending, then looks for lost rows.

Run it beside a Compose stack that has ClickHouse, with nothing else sending:

    TOKEN=<ingest token> python3 scripts/restart-test.py [restarts]

Each worker sends small batches with a key of their own over a kept-alive connection, and
sends a batch again until it gets a 200, as an OTLP exporter does; with RETRY=0 it sends each
batch once, as a producer that never retries does. Every restart recreates the container the
way a deploy does.

Exits 1 when a batch that got a 200 is missing or partial in a store in use, when a batch is
stored twice, or when the two stores of SENSORIUM_WRITE=both disagree. It also prints how many
batches failed their first try: ingest is not listening for a moment during a restart, and a
producer that never retries loses those.

ONESHOT=1 sends as Proxmox does: a new connection for each batch, a 5 second timeout, no
retry. Every batch must then get a 200, which takes the `front` service of compose.yaml.

VERSIONS="a b" restarts with deploy/rollout.sh, changing between those image tags.
"""
import collections, http.client, json, os, subprocess, sys, threading, time
from urllib.parse import urlparse

RESTARTS = int(sys.argv[1]) if len(sys.argv) > 1 else 10
WORKERS = int(os.environ.get("WORKERS", "16"))
ROWS = 5
ONESHOT = os.environ.get("ONESHOT") == "1"
RETRY = not ONESHOT and os.environ.get("RETRY", "1") != "0"
TIMEOUT = 5 if ONESHOT else 20
ROLLOUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "../deploy/rollout.sh")
VERSIONS = os.environ.get("VERSIONS", "").split()
URL = urlparse(os.environ.get("INGEST_URL", "http://127.0.0.1:8787"))
HEADERS = {"content-type": "application/json", "authorization": "Bearer " + os.environ["TOKEN"]}
RUN = f"r{int(time.time())}"

stop = threading.Event()
lock = threading.Lock()
acked, first_failed, causes, waits = set(), set(), collections.Counter(), []


def body(signal, key):
    now = str(time.time_ns())
    text = lambda k, v: {"key": k, "value": {"stringValue": v}}
    if signal == "logs":
        records = [{"timeUnixNano": now, "body": {"stringValue": f"{key}/{i}"}} for i in range(ROWS)]
        return {"resourceLogs": [{"scopeLogs": [{"logRecords": records}]}]}
    # The series stay the same and the value carries the key, so the dictionary does not grow.
    _, worker, n = key.split("-")
    value = int(worker) * 10_000_000 + int(n)
    metrics = [{"name": RUN, "gauge": {"dataPoints": [{"timeUnixNano": now, "asDouble": value, "attributes": [text("i", str(i))]}]}} for i in range(ROWS)]
    return {"resourceMetrics": [{"scopeMetrics": [{"metrics": metrics}]}]}


def worker(w):
    signal = "logs" if w % 2 else "metrics"
    conn, n = None, 0
    while not stop.is_set():
        n += 1
        key = f"{RUN}-{w}-{n}"
        payload = json.dumps(body(signal, key))
        tries = 0
        while True:
            tries += 1
            t0 = time.time()
            try:
                conn = conn or http.client.HTTPConnection(URL.hostname, URL.port, timeout=TIMEOUT)
                conn.request("POST", f"/v1/{signal}", payload, HEADERS)
                res = conn.getresponse()
                res.read()
                status = str(res.status)
                if res.getheader("connection", "").lower() == "close" or ONESHOT:
                    conn.close()
                    conn = None
            except Exception as e:
                status, conn = type(e).__name__, None
            with lock:
                waits.append(time.time() - t0)
                if status == "200":
                    acked.add((signal, key))
                    break
                causes[status] += 1
                first_failed.add((signal, key))
            time.sleep(0.1)
            if not RETRY:
                break


def sql(service, *cmd):
    return subprocess.run(["docker", "compose", "exec", "-T", service, *cmd], check=True, capture_output=True, text=True, stdin=subprocess.DEVNULL).stdout


def stored(store):
    """Rows per batch key in one store."""
    if store == "postgres":
        run = lambda q: sql("postgres", "psql", "-U", "sensorium", "-d", "sensorium", "-AtF", "\t", "-c", q)
        logs = run(f"select split_part(body, '/', 1), count(*) from logs where body like '{RUN}-%' group by 1")
        points = run(f"select value::bigint, count(*) from metric_samples m join metric_series s on s.id = m.series_id where s.metric_name = '{RUN}' group by 1")
    else:
        run = lambda q: sql("clickhouse", "clickhouse-client", "-d", "sensorium", "-q", q)
        logs = run(f"select splitByChar('/', body)[1], count() from logs where body like '{RUN}-%' group by 1")
        points = run(f"select toInt64(value), count() from metric_samples where series_id in (select id from metric_series where metric_name = '{RUN}') group by 1")
    out = {("logs", k): int(c) for k, c in (l.split("\t") for l in logs.splitlines())}
    for v, c in (l.split("\t") for l in points.splitlines()):
        out[("metrics", f"{RUN}-{int(v) // 10_000_000}-{int(v) % 10_000_000}")] = int(c)
    return out


threads = [threading.Thread(target=worker, args=(w,)) for w in range(WORKERS)]
for t in threads:
    t.start()
time.sleep(2)
took = []
try:
    for i in range(RESTARTS):
        t0 = time.time()
        if VERSIONS:
            cmd, env = ["sh", ROLLOUT], {"SENSORIUM_VERSION": VERSIONS[i % len(VERSIONS)]}
        else:
            cmd, env = "docker compose up -d --no-deps --force-recreate --wait ingest".split(), {}
        subprocess.run(cmd, check=True, capture_output=True, stdin=subprocess.DEVNULL, env={**os.environ, **env})
        took.append(time.time() - t0)
        time.sleep(1)
finally:
    stop.set()
    for t in threads:
        t.join()

mode = sql("ingest", "printenv", "SENSORIUM_WRITE").strip() or "postgres"
print(f"write={mode} retry={RETRY} restarts={RESTARTS} slowest={max(took):.1f}s got 200={len(acked)} first try failed={len(first_failed)} {dict(causes)}")
waits.sort()
print(f"  send time: p50={waits[len(waits) // 2]:.2f}s p99={waits[int(len(waits) * 0.99)]:.2f}s max={waits[-1]:.2f}s")
bad = len(first_failed) if ONESHOT else 0
stores = {s: stored(s) for s in {"both": ["postgres", "clickhouse"]}.get(mode, [mode])}
for store, rows in stores.items():
    missing = sum(rows.get(k, 0) == 0 for k in acked)
    partial = sum(n % ROWS != 0 for n in rows.values())
    twice = sum(n > ROWS for n in rows.values())
    print(f"  {store}: batches={len(rows)} rows={sum(rows.values())} missing={missing} partial={partial} stored twice={twice}")
    bad += missing + partial + twice
if len(stores) == 2:
    pg, ch = stores.values()
    differ = sum(pg.get(k, 0) != ch.get(k, 0) for k in pg.keys() | ch.keys())
    print(f"  batches the stores disagree on: {differ}")
    bad += differ
sys.exit(1 if bad else 0)
