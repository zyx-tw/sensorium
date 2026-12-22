/**
 * How long a stopping ingest waits for the exports it already accepted. An export takes at
 * most a token lookup, a Postgres write (8 s) and a ClickHouse write (5 s each for new
 * series and samples), and compose.yaml's stop_grace_period leaves room for this.
 */
export const DRAIN_MS = 25_000;

/** The part of Bun's Server that stopping needs. */
export interface StoppableServer {
  readonly pendingRequests: number;
  stop(closeActiveConnections?: boolean): Promise<void>;
}

/**
 * Stops the receiver without dropping an export halfway: new connections are refused, idle
 * ones close, and every export in flight is written and answered first. Killed between the
 * two writes of SENSORIUM_WRITE=both, a batch would be in one store only; killed after the
 * write but before the answer, a retry would store it twice.
 *
 * Returns how many exports were still running at the deadline: 0 is a clean stop.
 */
export async function drain(server: StoppableServer, deadlineMs = DRAIN_MS): Promise<number> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), deadlineMs);
  });
  const result = await Promise.race([server.stop(), deadline]);
  clearTimeout(timer);
  return result === "late" ? server.pendingRequests : 0;
}
