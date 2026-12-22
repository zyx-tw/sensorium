import { afterEach, describe, expect, test } from "bun:test";
import type { Pool, Writer } from "@sensorium/db";
import { createIngestApp } from "../src/server.js";
import { drain } from "../src/shutdown.js";

const body = JSON.stringify({
  resourceLogs: [{ scopeLogs: [{ logRecords: [{ timeUnixNano: "1", body: { stringValue: "hi" } }] }] }],
});
const pool = { query: async () => ({ rows: [{ name: "p" }] }) } as unknown as Pool;

let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => server?.stop(true));

/** A receiver whose log write takes `ms`, and a promise for the moment a write begins. */
function slowIngest(ms: number) {
  let written = 0;
  let begun = () => {};
  const writing = new Promise<void>((resolve) => (begun = resolve));
  const writer = {
    insertLogs: async (rows: unknown[]) => {
      begun();
      await Bun.sleep(ms);
      written += rows.length;
      return rows.length;
    },
  } as unknown as Writer;
  server = Bun.serve({ port: 0, fetch: createIngestApp(pool, { writer }).fetch });
  const send = () =>
    fetch(`http://127.0.0.1:${server!.port}/v1/logs`, {
      method: "POST",
      body,
      headers: { authorization: "Bearer t", "content-type": "application/json" },
    });
  return { server, send, writing, written: () => written };
}

describe("drain", () => {
  test("writes and answers the export in flight, and takes no new one", async () => {
    const ingest = slowIngest(200);
    const inFlight = ingest.send();
    await ingest.writing;
    const done = drain(ingest.server);
    expect(await ingest.send().catch(() => "refused")).toBe("refused");
    expect(await done).toBe(0);
    expect(ingest.written()).toBe(1);
    expect((await inFlight).status).toBe(200);
  });

  test("gives up at the deadline and says how many exports were left", async () => {
    const ingest = slowIngest(60_000);
    const inFlight = ingest.send().catch(() => "cut");
    await ingest.writing;
    expect(await drain(ingest.server, 50)).toBe(1);
    await ingest.server.stop(true);
    expect(await inFlight).toBe("cut");
  });
});
