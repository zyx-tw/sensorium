import { createMcpHandler, isLegacyRequest, McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { postgresReader, type Pool, type Reader } from "@sensorium/db";
import { createMcpAuth, McpAuthError, type McpAuthConfig, type McpCaller } from "./auth.js";
import { createOAuth } from "./oauth.js";
import { registerTools } from "./tools.js";

export const SERVER_INFO = { name: "sensorium-mcp", title: "sensorium", version: "0.0.0" };

const INSTRUCTIONS = `sensorium stores the logs, traces and metrics that services send over OTLP, and these tools read them. Every tool only reads; every reader sees every project.

Start with whoami or list_projects. error_summary and service_health show what is failing now; query_logs, search, list_traces and query_traces narrow to the rows; query_metrics reads numbers over time.`;

function buildServer(reader: Reader, caller: McpCaller): McpServer {
  const server = new McpServer(SERVER_INFO, { instructions: INSTRUCTIONS });
  registerTools(server, reader, caller);
  return server;
}

/**
 * Builds the MCP endpoint as a Web Standard fetch handler (works with Bun.serve directly).
 * Stateless: the SDK's handler builds a fresh McpServer per request, which suits read-only
 * tools, and it serves both the 2025 and the 2026-07-28 protocol revisions.
 */
export function createMcpApp(
  pool: Pool,
  auth: McpAuthConfig | ReturnType<typeof createMcpAuth>,
  reader: Reader = postgresReader(pool),
) {
  const gate = "authenticate" in auth ? auth : createMcpAuth(auth);
  const oidc = "authenticate" in auth ? undefined : auth.oidc;
  const oauth =
    oidc?.facade &&
    createOAuth({
      issuer: oidc.issuer,
      resource: oidc.resource,
      upstreamClient: oidc.clientIds[0]!,
      secret: oidc.facade.secret,
      trustedRedirects: oidc.facade.trustedRedirects,
    });
  // The caller of each request, for whoami. The SDK hands the factory the request it serves.
  const callers = new WeakMap<Request, McpCaller>();
  const handler = createMcpHandler((ctx) => buildServer(reader, (ctx.requestInfo && callers.get(ctx.requestInfo)) ?? { kind: "static" }), {
    legacy: "reject",
    onerror: (err) => console.error("mcp:", err.message),
  });

  /**
   * 2025 clients get one JSON body, as they did before SDK v2: the SDK's own
   * legacy path answers over SSE, which breaks callers that parse the body
   * as JSON (the hum band, deploy/smoke.sh).
   */
  async function legacy(req: Request, parsedBody: unknown, caller: McpCaller): Promise<Response> {
    if (req.method !== "POST") {
      return Response.json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null }, { status: 405 });
    }
    const server = buildServer(reader, caller);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    try {
      return await transport.handleRequest(req, { parsedBody });
    } finally {
      void transport.close().catch(() => {});
      void server.close().catch(() => {});
    }
  }

  async function fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);

    if (req.method === "GET" && url.pathname === "/health") {
      return Response.json({ status: "ok" });
    }

    if (req.method === "GET" && url.pathname === "/ready") {
      return (await reader.ready())
        ? Response.json({ status: "ready" })
        : Response.json({ status: "database unavailable" }, { status: 503 });
    }

    const metadata = gate.metadataResponse(req, url);
    if (metadata) return metadata;

    if (oauth) {
      const answer = await oauth.handle(req, url);
      if (answer) return answer;
    }

    if (url.pathname !== "/mcp") {
      return Response.json({ error: "not found" }, { status: 404 });
    }

    let caller: McpCaller;
    try {
      caller = await gate.authenticate(req);
    } catch (err) {
      if (err instanceof McpAuthError) return gate.refusal(err);
      throw err;
    }
    let parsedBody: unknown;
    if (req.method === "POST") {
      try {
        parsedBody = await req.json();
      } catch {
        return Response.json({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null }, { status: 400 });
      }
    }
    if (await isLegacyRequest(req, parsedBody)) return legacy(req, parsedBody, caller);
    callers.set(req, caller);
    return handler.fetch(req, { parsedBody });
  }

  return { fetch };
}
