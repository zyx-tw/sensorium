<!-- 翻譯自 README.md @ docs/readme-template-v2。只翻 "For AI agents" 以上的章節，英文版更新時一起改。 -->

<div align="center">

<h1>sensorium</h1>

<p><strong>給 agent 用的可觀測性：OpenTelemetry 進，MCP 出。</strong></p>

[![CI](https://img.shields.io/github/actions/workflow/status/zyx-tw/sensorium/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/zyx-tw/sensorium/actions)
[![Image](https://img.shields.io/badge/ghcr.io-zyx--tw%2Fsensorium-111111?style=flat-square&logo=docker&logoColor=white)](https://github.com/zyx-tw/sensorium/pkgs/container/sensorium)
[![Live](https://img.shields.io/badge/live-sensorium.zyx.tw-000000?style=flat-square)](https://sensorium.zyx.tw)
[![License](https://img.shields.io/github/license/zyx-tw/sensorium?style=flat-square)](LICENSE)

[English](README.md) | **繁體中文** | [简体中文](README.zh-CN.md)

</div>

```console
$ error_summary { "project": "reel", "windowMinutes": 1440 }
{"project": "reel", "windowMinutes": 1440, "errorLogCount": 1, "errorSpanCount": 0, "topMessages": [{"body": "round failed", "count": 1}]}
```

你的服務早就會送 OpenTelemetry，但凌晨三點讀 log 的，越來越常是 agent，而不是盯著儀表板的人。sensorium 把許多服務的 log、trace 和 metric 存在同一個儲存（Postgres，量大時用 ClickHouse），再透過 MCP 交給 agent。「哪裡壞了？」變成一次工具呼叫。

## 功能

- **接收 OpenTelemetry**：在 `/v1/logs`、`/v1/traces` 和 `/v1/metrics` 接收 OTLP over HTTP，JSON 或 protobuf 都可以。
- **專案彼此隔離**：每個專案有自己的寫入權杖，由權杖決定資料寫到哪裡。
- **回答 agent**：在 `/mcp` 提供 8 個唯讀的 MCP 工具。
- **自動清除舊資料**：預設原始 metric 保留 14 天，5 分鐘 metric 彙總保留 90 天，span 和 log 保留 30 天。

## 快速開始

```sh
curl -fsSLO https://raw.githubusercontent.com/zyx-tw/sensorium/main/compose.yaml
curl -fsSL -o .env https://raw.githubusercontent.com/zyx-tw/sensorium/main/.env.example
# 在 .env 設定 POSTGRES_PASSWORD 和 SENSORIUM_MCP_TOKEN，例如用 `openssl rand -hex 32` 產生
docker compose up -d
```

這會啟動 Postgres 並套用 schema，同時從 `ghcr.io/zyx-tw/sensorium` 執行 8787 port 的接收端、8788 port 的 MCP 端點，以及每小時一次的清除工作。

> [!IMPORTANT]
> 兩個 port 都只聽 127.0.0.1，權杖放在 Authorization 標頭裡傳送。在機器外的任何東西連進來之前，前面要先放一個有 TLS 的反向代理。

兩個端點共用一個網域時，代理把 `/mcp`（用 OAuth 時還有 `/.well-known/oauth-protected-resource`）送到 8788，其他都送到 8787。Caddy 的寫法：

```caddyfile
sensorium.example.com {
	handle /mcp* /.well-known/oauth-protected-resource* {
		reverse_proxy 127.0.0.1:8788
	}
	handle {
		reverse_proxy 127.0.0.1:8787
	}
}
```

不用 Docker 的話，[deploy/](deploy/) 有給 Bun 加本機 Postgres 用的 systemd unit。

## 使用方式

1. 註冊專案。權杖只會印出一次，對同一個名稱再執行一次會輪替權杖。

   ```sh
   docker compose run --rm ingest register-project my-service
   ```

2. 把服務的 OpenTelemetry exporter 指向 sensorium：

   ```sh
   OTEL_EXPORTER_OTLP_ENDPOINT=https://sensorium.example.com
   OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
   OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20<ingest token>
   ```

   sensorium 收 OTLP/HTTP，未壓縮或 gzip 都可以，但不收 gRPC。只會送 gRPC 的 exporter，前面要放一個 OpenTelemetry Collector，參考 [collector/](collector/)。

3. 連接 agent：

   ```sh
   claude mcp add --transport http sensorium https://sensorium.example.com/mcp \
     --header "Authorization: Bearer <SENSORIUM_MCP_TOKEN>"
   ```

4. 問它哪裡壞了。通常先呼叫 `error_summary` 和 `top_sources`。

| 工具 | 回傳 |
|------|------|
| `list_projects` | 所有專案和最後活動時間 |
| `query_logs`、`query_traces`、`list_traces` | 可篩選的 log、span 和完整 trace |
| `error_summary` | 錯誤 log 和錯誤 span 的數量，以及最常出現的訊息和各自最早、最晚出現的時間 |
| `service_health` | 每個服務與路由的請求數、錯誤數，以及精確的 p50、p95、p99 延遲 |
| `top_sources` | 最常出現的用戶端、國家和路由 |
| `query_metrics` | 依名稱查 metric 資料點，或用 `step` 取每個 series 的區間彙總 |
| `search` | 在 log 和 span 裡做文字搜尋 |
| `agent_usage` | 從 `gen_ai.*` span 算出每個模型與工具的 token、呼叫、錯誤與延遲 |
| `storage_stats` | 資料庫大小、分區，以及沒有資料或被拒收的專案 |

每個工具都是唯讀，並回傳結構化內容。伺服器的資料庫連線也是唯讀。

`GET /ready`（ingest 與 MCP）只在資料庫有回應時回 200。`GET /health` 只代表程序活著。

## 設定

在 `.env` 設定這些值，[.env.example](.env.example) 有每一項的說明。

| 參數 | 作用 | 預設 |
|------|------|------|
| `POSTGRES_PASSWORD` | 內建 Postgres 的密碼 | 必填 |
| `SENSORIUM_MCP_TOKEN` | agent 送到 `/mcp` 的固定 bearer 權杖 | 這個或 OIDC 擇一 |
| `SENSORIUM_MCP_OIDC_ISSUER`、`SENSORIUM_MCP_RESOURCE`、`SENSORIUM_MCP_OIDC_CLIENT_IDS`、`SENSORIUM_MCP_OIDC_ROLE` | 接受這個 issuer 發給這個 `/mcp` 網址、來自這些 client 的 OAuth access token，且必須帶這個 realm 角色(必填，`*` 表示 realm 內任何人)；並提供 protected resource metadata | 不設 |
| `SENSORIUM_VERSION` | compose 執行的映像檔 tag | `latest` |
| `SENSORIUM_BIND` | 兩個 port 監聽的位址 | `127.0.0.1` |
| `SENSORIUM_INGEST_PORT`、`SENSORIUM_MCP_PORT` | 對外開放的 port | `8787`、`8788` |
| `SENSORIUM_RETENTION_METRIC_DAYS` | 原始 metric 資料點保留天數 | `14` |
| `SENSORIUM_RETENTION_ROLLUP_DAYS` | 5 分鐘 metric 彙總保留天數 | `90` |
| `SENSORIUM_RETENTION_SPAN_DAYS`、`SENSORIUM_RETENTION_LOG_DAYS` | span 和 log 保留天數 | `30` |
| `SENSORIUM_RETENTION_AHEAD_DAYS` | 預先建立幾天的分區 | `7` |
| `COMPOSE_PROFILES=clickhouse`、`CLICKHOUSE_PASSWORD`、`CLICKHOUSE_URL` | 啟動並連到 ClickHouse | 未設定 |
| `SENSORIUM_WRITE` | metric、span、log 寫到哪裡：`postgres`、`both` 或 `clickhouse` | `postgres` |
| `SENSORIUM_READ` | MCP 工具從哪裡讀：`postgres` 或 `clickhouse` | `postgres` |
| `SENSORIUM_CLICKHOUSE_MEMORY` | ClickHouse 容器的記憶體上限 | `1g` |
| `SENSORIUM_FRONT_PORT` | 開 `front` profile 時，對外收資料的 port | `8787` |
| `DATABASE_URL`、`PORT`、`MCP_PORT` | 只有從原始碼執行時需要 | |

依實際流量估算 metric 的保留天數。每個資料點在 Postgres 約佔 90 bytes，在 ClickHouse 只要幾 bytes。每個不同的 series 只存一次。

## 儲存

Postgres 一定存專案、token 雜湊和 metric series。metric、span、log 預設存在 Postgres，也可以改存 ClickHouse（欄式儲存，同樣的資料只佔一小部分空間）。兩邊的 MCP 工具回答相同，由 `packages/db/test/contract.test.ts` 檢查。

ClickHouse 跑在同一個 Compose 檔，記憶體上限是 `SENSORIUM_CLICKHOUSE_MEMORY`。每張表依 `SENSORIUM_RETENTION_*` 用 TTL 整天到期。新實例可以直接用 ClickHouse：設定 3 個 `CLICKHOUSE` 鍵、`SENSORIUM_WRITE=clickhouse` 和 `SENSORIUM_READ=clickhouse`。

### 搬到 ClickHouse

有歷史資料的實例可以不中斷地搬。最後一步之前，Postgres 都是正本。

1. 設定 `COMPOSE_PROFILES`、`CLICKHOUSE_PASSWORD`、`CLICKHOUSE_URL` 和 `SENSORIUM_WRITE=both`，執行 `docker compose up -d`，記下時間。
2. 複製歷史：`docker compose run --rm migrate backfill --before <那個時間> --rollups`，可以重跑。
3. 比對：`docker compose run --rm migrate compare --days 8` 印出兩邊每天每種訊號的筆數，有差異就以 2 結束。
4. 設定 `SENSORIUM_READ=clickhouse`，執行 `docker compose up -d`。
5. 沒有程式直接讀 Postgres 的遙測表之後，設定 `SENSORIUM_WRITE=clickhouse`。

第 5 步之前要退回，設定 `SENSORIUM_READ=postgres` 即可。第 5 步之後，Postgres 會缺少之後收到的資料。舊表會留到你刪除為止。

### 部署時不漏資料

Compose 換 ingest 容器時，有幾秒沒有程式在收資料。OpenTelemetry 的 exporter 會重送；Proxmox 這類不重送的來源就會掉資料。`front` profile 用一個小 Caddy 守住對外的 port：在 `COMPOSE_PROFILES` 加上 `front`，設定 `SENSORIUM_INGEST_PORT=0`，執行一次 `docker compose up -d`。之後升版改用 `sh deploy/rollout.sh`，新容器健康後才停舊的。

## 運作方式

```mermaid
flowchart LR
    producer["producer"] -->|"OTLP/HTTP\n+ project token"| ingest
    collector["OTel Collector\n(optional)"] -->|"OTLP/HTTP\n+ project token"| ingest
    producer -.->|"or through"| collector

    subgraph sensorium
        ingest["apps/ingest\n(OTLP/HTTP receiver)"] --> pg[("Postgres\nlogs, spans, metric samples\n+ series, rollups, projects")]
        mcp["apps/mcp\n(read-only MCP)"] --> pg
    end

    agent["agent"] -->|"MCP token"| mcp
```

- 註冊時，每個寫入權杖綁定一個專案。sensorium 會記下 producer 宣稱的 `service.namespace`，但不會用它來分專案，只由權杖決定。
- MCP 端點用一組共用權杖給信任的讀取者，可以跨專案讀取。
- `metric_samples`、`metric_rollups`、`spans`、`logs` 每個 UTC 日一個分區，清除時直接刪整張表，空間立刻釋放。
- 每個 metric series（名稱、種類、attributes、resource）只在 `metric_series` 存一次，每個資料點是 `(series_id, ts, value)`。`metric_points` 是把它們接回來的 view。
- 清除工作每小時跑一次。它先把完成的 5 分鐘區間彙總進 `metric_rollups`，還沒彙總的原始資料點不會被刪。

## 限制

- 接收 `application/json` 或 `application/x-protobuf` 的 OTLP/HTTP，未壓縮或 `Content-Encoding: gzip`。其他類型回 415。
- 資料庫出錯回 503 加 `Retry-After`；同時超過 `SENSORIUM_INGEST_MAX_IN_FLIGHT`（32）筆回 429，exporter 會重送。只有永遠存不進去的內容才回 400。
- 內容上限 `SENSORIUM_INGEST_MAX_BODY_BYTES`（64 MiB），gzip 解壓後也算；超過回 413。
- histogram、exponential histogram、summary 資料點用指標名稱存 `sum`，另存 `<name>.count`（有送才存 `.min`、`.max`、`.quantile`）。分桶存成 `<name>.bucket`：每個 `le` 上界的累計數量，最後一個是 `+Inf`。
- log 的嚴重度：有 `severityNumber` 就存它的短名稱（`ERROR`、`WARN`…），沒有才存 `severityText`。沒有時間戳時改用 observed time，再沒有就用收到的時間。
- 接收端還沒有速率限制，也沒有內容大小上限。
- `search` 用的是 `ILIKE`，不是全文檢索。
- `top_sources` 直接從 jsonb 屬性讀欄位，還沒有專用欄位或索引。
- sensorium 只在進站的 span 設 `http_status_code`，所以被呼叫端的狀態不會影響 `error_summary` 或 `top_sources`。

## 其他

給 AI agent 的結構化資訊與開發說明在[英文版](README.md#for-ai-agents)。

## 授權

[MIT](LICENSE)
