/**
 * A small client for ClickHouse's HTTP interface. Queries take named parameters
 * ({name:Type} in the SQL, sent as param_name), so no value is ever spliced into SQL.
 * The password travels in a header and never appears in an error message.
 */

export type ChParam = string | number | boolean | Date | null | readonly (string | number)[];

export interface ClickHouseOptions {
  /** Per request; a slow query or a stuck server fails instead of hanging ingest. */
  timeoutMs?: number;
  /** Refuse every write in the session (readonly=2 still lets a query carry its own settings). */
  readonly?: boolean;
  /**
   * Requests in flight at once; the rest wait their turn. A Postgres pool holds 10
   * connections, so a burst of tool calls queues there; without a cap the same burst
   * starts every query in ClickHouse at once and can pass its memory limit.
   */
  maxConcurrent?: number;
}

/** Lets `limit` callers run at once and queues the rest in arrival order. */
class Gate {
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly limit: number) {}

  /** Resolves with a release function once a slot is free, or rejects when the signal aborts first. */
  acquire(signal: AbortSignal): Promise<() => void> {
    const release = () => {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    };
    if (this.active < this.limit) {
      this.active++;
      return Promise.resolve(release);
    }
    return new Promise((resolve, reject) => {
      const go = () => {
        signal.removeEventListener("abort", stop);
        resolve(release);
      };
      const stop = () => {
        const i = this.waiting.indexOf(go);
        if (i >= 0) this.waiting.splice(i, 1);
        reject(signal.reason);
      };
      this.waiting.push(go);
      signal.addEventListener("abort", stop, { once: true });
    });
  }
}

function formatParam(value: ChParam): string {
  if (value === null) return "\\N";
  if (value instanceof Date) return formatTime(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => (typeof v === "number" ? String(v) : `'${String(v).replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`)).join(",")}]`;
  }
  return String(value);
}

/** A Date as ClickHouse's DateTime64 text, in UTC, to the millisecond. */
export function formatTime(d: Date): string {
  return d.toISOString().replace("T", " ").replace("Z", "");
}

/**
 * ClickHouse exception codes that mean the rows themselves cannot be stored
 * (a value that does not parse or fit its column): retrying cannot help.
 */
const BAD_DATA_CODES = new Set([6, 26, 27, 38, 41, 53, 69, 72, 117, 130, 131]);

export class ClickHouseError extends Error {
  /** The ClickHouse exception code, when the server sent one. */
  readonly chCode: number | null;
  /** True when the data is bad, not the server: ingest answers 400 instead of 503. */
  readonly permanent: boolean;

  constructor(
    readonly status: number,
    body: string,
  ) {
    super(`clickhouse ${status}: ${body.slice(0, 500).trim()}`);
    const m = /Code: (\d+)\./.exec(body);
    this.chCode = m ? Number(m[1]) : null;
    this.permanent = status === 400 && this.chCode !== null && BAD_DATA_CODES.has(this.chCode);
  }
}

export class ClickHouse {
  readonly database: string;
  private readonly base: string;
  private readonly headers: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly fixed: Record<string, string | number>;
  private readonly gate: Gate | null;

  constructor(url: string, options: ClickHouseOptions = {}) {
    const u = new URL(url);
    this.database = decodeURIComponent(u.pathname.replace(/^\//, "")) || "default";
    this.headers = {
      "X-ClickHouse-User": decodeURIComponent(u.username || "default"),
      "X-ClickHouse-Key": decodeURIComponent(u.password),
      "X-ClickHouse-Database": this.database,
    };
    u.username = "";
    u.password = "";
    u.pathname = "/";
    this.base = u.toString();
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fixed = options.readonly ? { readonly: 2, max_execution_time: Math.ceil(this.timeoutMs / 1000) } : {};
    this.gate = options.maxConcurrent ? new Gate(options.maxConcurrent) : null;
  }

  private async request(sql: string, body: string | undefined, settings: Record<string, string | number>): Promise<string> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...settings, ...this.fixed })) qs.set(k, String(v));
    // The statement goes in the body unless the body carries rows, as an INSERT does.
    if (body !== undefined) qs.set("query", sql);
    // The time spent waiting for a slot counts against the same timeout.
    const signal = AbortSignal.timeout(this.timeoutMs);
    const release = this.gate ? await this.gate.acquire(signal) : null;
    try {
      const res = await fetch(`${this.base}?${qs}`, { method: "POST", headers: this.headers, body: body ?? sql, signal });
      const text = await res.text();
      if (!res.ok) throw new ClickHouseError(res.status, text);
      return text;
    } finally {
      release?.();
    }
  }

  private static settings(params: Record<string, ChParam>): Record<string, string | number> {
    const settings: Record<string, string | number> = {
      session_timezone: "UTC",
      date_time_output_format: "iso",
      output_format_json_quote_64bit_integers: 0,
      output_format_json_quote_denormals: 0,
    };
    for (const [k, v] of Object.entries(params)) settings[`param_${k}`] = formatParam(v);
    return settings;
  }

  /** Rows of a SELECT, one object per row. */
  async query<T>(sql: string, params: Record<string, ChParam> = {}): Promise<T[]> {
    const text = await this.request(`${sql}\nFORMAT JSONEachRow`, undefined, ClickHouse.settings(params));
    const rows: T[] = [];
    for (const line of text.split("\n")) if (line) rows.push(JSON.parse(line) as T);
    return rows;
  }

  /** A statement with no result rows (DDL, DELETE, INSERT ... SELECT). */
  async exec(sql: string, params: Record<string, ChParam> = {}, settings: Record<string, string | number> = {}): Promise<void> {
    await this.request(sql, undefined, { ...ClickHouse.settings(params), ...settings });
  }

  /**
   * Inserts rows as JSONEachRow. Async inserts batch many small exports into one part;
   * waiting for the flush means a 200 to the producer only follows a durable write.
   */
  async insert(table: string, rows: object[]): Promise<void> {
    if (rows.length === 0) return;
    const body = rows.map((r) => JSON.stringify(r)).join("\n");
    await this.request(`INSERT INTO ${table} FORMAT JSONEachRow`, body, {
      async_insert: 1,
      wait_for_async_insert: 1,
      date_time_input_format: "best_effort",
      input_format_skip_unknown_fields: 0,
    });
  }

  /** INSERT ... SELECT ... FROM input(...): rows go through a SELECT, to build aggregate states. */
  async insertSelect(sql: string, rows: object[]): Promise<void> {
    if (rows.length === 0) return;
    const body = rows.map((r) => JSON.stringify(r)).join("\n");
    await this.request(`${sql} FORMAT JSONEachRow`, body, { date_time_input_format: "best_effort" });
  }

  async ping(): Promise<boolean> {
    try {
      await this.request("SELECT 1", undefined, {});
      return true;
    } catch {
      return false;
    }
  }
}
