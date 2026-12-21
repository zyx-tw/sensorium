import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";

/**
 * The OAuth authorization server MCP clients see, in front of an OpenID Connect issuer
 * (Keycloak). The issuer keeps its registration closed, so a client that follows the MCP
 * spec (protected resource metadata, then RFC 8414 metadata, then a client ID metadata
 * document or dynamic registration) signs in here instead. Every sign-in goes on to the
 * issuer with one public client, and the tokens a client gets are the issuer's own:
 * /mcp checks them exactly as before.
 *
 * Nothing is stored. A registered client id, the sign-in in flight and the code a client
 * redeems are each sealed (AES-256-GCM, keys derived from SENSORIUM_MCP_OAUTH_SECRET), so
 * registration cannot fill a table. The issuer keeps codes single-use and checks the
 * client's own PKCE verifier.
 *
 * Clients, in the order the MCP spec prefers them:
 * - the preset client: the issuer's client id itself, for clients configured with it;
 * - a client ID metadata document: client_id is an https URL serving the client's metadata;
 * - dynamic registration (RFC 7591): a sealed id, for clients that support nothing else.
 */
export interface OAuthConfig {
  /** The OpenID Connect issuer the sign-in goes on to. */
  issuer: string;
  /** This server's /mcp URL. Its origin is this authorization server's issuer. */
  resource: string;
  /** The public client at the issuer every sign-in uses. Also accepted as a preset client id. */
  upstreamClient: string;
  /** The secret the sealing keys come from. */
  secret: string;
  /** Redirects of the preset client that sign in without the consent page. */
  trustedRedirects?: string[];
  /** For tests: the fetch used for the issuer and for metadata documents. */
  fetch?: typeof fetch;
}

type AuthMethod = "none" | "client_secret_basic" | "client_secret_post";
interface Client {
  id: string;
  name: string;
  redirects: string[];
  method: AuthMethod;
  /** Redirects the person is not asked about. */
  trusted: string[];
  /** A client ID metadata document may name an https callback on its own site. */
  sameSite?: string;
}

/** One sign-in, from the client's authorization request to its code. */
interface Flight {
  c: string; // digest of the client id
  n: string; // client name, for the consent page
  r: string; // the client's redirect URI
  s: string; // the client's state
  p: string; // the client's PKCE S256 challenge
  b: string; // digest of this browser's cookie
  exp: number;
}
interface SealedCode {
  k: string;
  c: string;
  r: string;
  exp: number;
}
interface SealedClient {
  n: string;
  r: string[];
  m: AuthMethod;
}

type Kind = "client" | "consent" | "state" | "code";
const now = () => Math.floor(Date.now() / 1000);
const digest = (value: string) => createHash("sha256").update(value).digest("base64url");
const noStore = { "cache-control": "no-store" };
const upstreamScope = "openid offline_access";
const clientPrefix = "smc_";

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Hosted callbacks a dynamically registered client may name, matched exactly. */
const hosted = new Set([
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
  "https://chatgpt.com/connector_platform_oauth_redirect",
]);

/** A loopback redirect (RFC 8252 7.3): plain http on this machine with a port. */
function loopbackRedirect(value: string): boolean {
  const match = value.match(/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::([0-9]{1,5}))?(?:[/?][^#]*)?$/);
  if (!match || !URL.canParse(value)) return false;
  return match[1] === undefined || (Number(match[1]) >= 1 && Number(match[1]) <= 65535);
}

/**
 * Whether redirect matches a registered one. A loopback redirect matches on everything but the
 * port, which a native client picks when it starts (RFC 8252 section 7.3).
 */
function sameRedirect(registered: string, redirect: string): boolean {
  if (registered === redirect) return true;
  if (!loopbackRedirect(registered) || !loopbackRedirect(redirect)) return false;
  const a = new URL(registered);
  const b = new URL(redirect);
  return a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
}

/**
 * A redirect any client may use: a hosted callback above, or loopback http. Every other
 * address is refused, so this server never sends a person to an address nobody set up.
 */
function allowedRedirect(value: unknown): boolean {
  return typeof value === "string" && value.length <= 512 && (hosted.has(value) || loopbackRedirect(value));
}

/** A client_id that names a metadata document: https, a path, no fragment, user or IP literal. */
export function metadataDocumentUrl(id: string): URL | null {
  if (id.length > 512 || !id.startsWith("https://") || !URL.canParse(id)) return null;
  const url = new URL(id);
  if (url.pathname === "/" || url.hash || url.username || url.password || url.port) return null;
  const host = url.hostname;
  if (!host.includes(".") || /^[0-9.]+$/.test(host) || host.startsWith("[") || host.endsWith(".local") || host.endsWith(".internal")) return null;
  return url;
}

export function createOAuth(config: OAuthConfig) {
  const doFetch = config.fetch ?? fetch;
  const origin = new URL(config.resource).origin;
  const issuer = origin;
  const callbackUrl = `${origin}/oauth/callback`;
  const cookieName = origin.startsWith("https:") ? "__Host-sensorium-mcp-oauth" : "sensorium-mcp-oauth";
  const upstreamIssuer = config.issuer.replace(/\/+$/, "");
  const trusted = config.trustedRedirects ?? [];
  const derive = (info: string) => Buffer.from(hkdfSync("sha256", config.secret, "", info, 32));
  // One key per kind: a value sealed for one use never opens as another.
  const keys: Record<Kind, Buffer> & { mac: Buffer } = {
    client: derive("sensorium mcp oauth client v1"),
    consent: derive("sensorium mcp oauth consent v1"),
    state: derive("sensorium mcp oauth state v1"),
    code: derive("sensorium mcp oauth code v1"),
    mac: derive("sensorium mcp oauth client secret v1"),
  };

  function seal(kind: Kind, value: object): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", keys[kind], iv);
    cipher.setAAD(Buffer.from(kind));
    const body = Buffer.concat([cipher.update(deflateRawSync(Buffer.from(JSON.stringify(value)))), cipher.final()]);
    return Buffer.concat([iv, body, cipher.getAuthTag()]).toString("base64url");
  }

  /** What seal(kind, …) made, or null for anything else, tampered or expired. */
  function unseal<T extends { exp?: number }>(kind: Kind, text: string | null | undefined): T | null {
    if (!text || text.length > 8192 || !/^[A-Za-z0-9_-]+$/.test(text)) return null;
    const raw = Buffer.from(text, "base64url");
    if (raw.length < 29 || raw.toString("base64url") !== text) return null;
    try {
      const decipher = createDecipheriv("aes-256-gcm", keys[kind], raw.subarray(0, 12));
      decipher.setAAD(Buffer.from(kind));
      decipher.setAuthTag(raw.subarray(raw.length - 16));
      const plain = Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]);
      const value = JSON.parse(inflateRawSync(plain, { maxOutputLength: 65536 }).toString()) as T;
      if (typeof value !== "object" || value === null) return null;
      if (value.exp !== undefined && value.exp < now()) return null;
      return value;
    } catch {
      return null;
    }
  }

  const clientSecret = (id: string) => createHmac("sha256", keys.mac).update(id).digest("base64url");

  // ── Client ID metadata documents ──────────────────────────────────────────

  const documents = new Map<string, { client: Client | null; until: number }>();

  /** The client a metadata document describes, read at most every 5 minutes. */
  async function documentClient(url: URL): Promise<Client | null> {
    const key = url.toString();
    const cached = documents.get(key);
    if (cached && cached.until > Date.now()) return cached.client;
    let client: Client | null = null;
    try {
      const res = await doFetch(key, {
        headers: { accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
      });
      const text = res.ok ? await res.text() : "";
      if (text && text.length <= 5120) {
        const doc = JSON.parse(text) as Record<string, unknown>;
        const redirects = doc.redirect_uris;
        const method = doc.token_endpoint_auth_method ?? "none";
        if (
          doc.client_id === key &&
          method === "none" &&
          Array.isArray(redirects) &&
          redirects.length >= 1 &&
          redirects.length <= 10 &&
          redirects.every((r) => typeof r === "string" && r.length <= 512)
        ) {
          const name = typeof doc.client_name === "string" && doc.client_name.trim() ? [...doc.client_name.trim()].slice(0, 80).join("") : url.hostname;
          client = { id: key, name, redirects: redirects as string[], method: "none", trusted: [], sameSite: url.origin };
        }
      }
    } catch {
      client = null;
    }
    if (documents.size > 200) documents.clear();
    documents.set(key, { client, until: Date.now() + (client ? 300_000 : 30_000) });
    return client;
  }

  // ── Clients ───────────────────────────────────────────────────────────────

  /** The client behind a client_id, or null. */
  async function findClient(id: string | null | undefined): Promise<Client | null> {
    if (!id) return null;
    if (id === config.upstreamClient) {
      return { id, name: "MCP client", redirects: [], method: "none", trusted };
    }
    const doc = metadataDocumentUrl(id);
    if (doc) return documentClient(doc);
    if (!id.startsWith(clientPrefix)) return null;
    const sealed = unseal<SealedClient & { exp?: number }>("client", id.slice(clientPrefix.length));
    if (!sealed || !Array.isArray(sealed.r) || sealed.r.length < 1 || !sealed.r.every(allowedRedirect)) return null;
    return { id, name: sealed.n, redirects: sealed.r, method: sealed.m, trusted: [] };
  }

  /** Whether redirect is one this client may use. */
  function clientRedirect(client: Client, redirect: string): boolean {
    if (client.id === config.upstreamClient) return trusted.includes(redirect) || allowedRedirect(redirect);
    if (!client.redirects.some((registered) => sameRedirect(registered, redirect))) return false;
    if (allowedRedirect(redirect)) return true;
    // A metadata document vouches for a callback on its own site, over https.
    return !!client.sameSite && redirect.startsWith("https://") && URL.canParse(redirect) && new URL(redirect).origin === client.sameSite;
  }

  /** RFC 7591 registration: the response, or an error code. */
  function register(body: unknown): { ok: true; client: Record<string, unknown> } | { ok: false; error: string } {
    if (typeof body !== "object" || body === null || Array.isArray(body)) return { ok: false, error: "invalid_client_metadata" };
    const data = body as Record<string, unknown>;
    const redirects = data.redirect_uris;
    if (!Array.isArray(redirects) || redirects.length < 1 || redirects.length > 10 || !redirects.every(allowedRedirect)) {
      return { ok: false, error: "invalid_redirect_uri" };
    }
    const method = (data.token_endpoint_auth_method ?? "none") as AuthMethod;
    if (!["none", "client_secret_basic", "client_secret_post"].includes(method)) return { ok: false, error: "invalid_client_metadata" };
    const grants = data.grant_types ?? ["authorization_code"];
    if (!Array.isArray(grants) || !grants.every((g) => g === "authorization_code" || g === "refresh_token")) {
      return { ok: false, error: "invalid_client_metadata" };
    }
    const responses = data.response_types ?? ["code"];
    if (!Array.isArray(responses) || !responses.every((r) => r === "code")) return { ok: false, error: "invalid_client_metadata" };
    const name = typeof data.client_name === "string" && data.client_name.trim() ? [...data.client_name.trim()].slice(0, 80).join("") : "MCP client";
    const id = clientPrefix + seal("client", { n: name, r: redirects, m: method } satisfies SealedClient);
    if (id.length - clientPrefix.length > 8192) return { ok: false, error: "invalid_redirect_uri" };
    return {
      ok: true,
      client: {
        client_id: id,
        client_id_issued_at: now(),
        ...(method === "none" ? {} : { client_secret: clientSecret(id), client_secret_expires_at: 0 }),
        client_name: name,
        redirect_uris: redirects,
        token_endpoint_auth_method: method,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      },
    };
  }

  /** The client a token or revocation request authenticates as, or null. */
  async function authenticate(req: Request, form: URLSearchParams): Promise<Client | null> {
    let id = form.get("client_id");
    let secret = form.get("client_secret");
    const basic = req.headers.get("authorization")?.match(/^Basic\s+([A-Za-z0-9+/=]+)$/i)?.[1];
    if (basic) {
      const text = Buffer.from(basic, "base64").toString();
      const colon = text.indexOf(":");
      if (colon < 0) return null;
      try {
        id = decodeURIComponent(text.slice(0, colon).replace(/\+/g, " "));
        secret = decodeURIComponent(text.slice(colon + 1).replace(/\+/g, " "));
      } catch {
        return null;
      }
      if (form.has("client_id") && form.get("client_id") !== id) return null;
    }
    const client = await findClient(id);
    if (!client) return null;
    if (client.method !== "none") {
      if (!secret || !sameText(secret, clientSecret(client.id))) return null;
      if (client.method === "client_secret_basic" && !basic) return null;
    }
    return client;
  }

  // ── Answers ───────────────────────────────────────────────────────────────

  function oauthError(error: string, status = 400): Response {
    console.warn("mcp oauth: refused", error, status);
    return Response.json({ error }, { status, headers: noStore });
  }

  function restart(why: string): Response {
    console.warn("mcp oauth: refused", why, 400);
    return new Response("This sign-in has expired. Go back to the app and connect again.", {
      status: 400,
      headers: { ...noStore, "content-type": "text/plain; charset=utf-8" },
    });
  }

  function toClient(redirect: string, state: string, params: Record<string, string>): string {
    const url = new URL(redirect);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    if (state) url.searchParams.set("state", state);
    url.searchParams.set("iss", issuer);
    return url.toString();
  }

  function readCookie(req: Request): string | null {
    for (const part of (req.headers.get("cookie") ?? "").split(";")) {
      const [name, ...rest] = part.trim().split("=");
      if (name === cookieName) return rest.join("=");
    }
    return null;
  }

  const setCookie = (value: string, seconds: number) =>
    `${cookieName}=${value}; Path=/; Max-Age=${seconds}; HttpOnly; SameSite=Lax${origin.startsWith("https:") ? "; Secure" : ""}`;

  function sameBrowser(flight: Flight, req: Request): boolean {
    const cookie = readCookie(req);
    return !!cookie && sameText(digest(cookie), flight.b);
  }

  /** The issuer's sign-in for this flight, with the client's own PKCE challenge. */
  function upstreamAuthorize(flight: Flight): string {
    const params = new URLSearchParams({
      client_id: config.upstreamClient,
      redirect_uri: callbackUrl,
      response_type: "code",
      scope: upstreamScope,
      state: seal("state", flight),
      code_challenge: flight.p,
      code_challenge_method: "S256",
    });
    return `${upstreamIssuer}/protocol/openid-connect/auth?${params}`;
  }

  /** A POST to the issuer as the upstream client; the answer as this server gives it. */
  async function upstream(endpoint: "token" | "revoke", values: Record<string, string>): Promise<Response> {
    let res: Response;
    try {
      res = await doFetch(`${upstreamIssuer}/protocol/openid-connect/${endpoint}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ ...values, client_id: config.upstreamClient }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      return oauthError("temporarily_unavailable", 503);
    }
    if (endpoint === "revoke") return res.ok ? Response.json({}, { headers: noStore }) : oauthError("temporarily_unavailable", 503);
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (res.status === 200 && typeof body?.access_token === "string") {
      return Response.json(body, { headers: { ...noStore, pragma: "no-cache" } });
    }
    // The issuer's refusal, by code only: its description can name a person.
    if (res.status >= 400 && res.status < 500 && typeof body?.error === "string" && /^[a-z_]{1,64}$/.test(body.error)) {
      return oauthError(body.error === "unauthorized_client" ? "invalid_grant" : body.error, 400);
    }
    console.warn("mcp oauth: issuer token endpoint answered", res.status);
    return oauthError("temporarily_unavailable", 503);
  }

  /** A form or JSON body up to 64 KB, or null. */
  async function smallBody(req: Request): Promise<string | null> {
    if (Number(req.headers.get("content-length") ?? 0) > 65536) return null;
    const text = await req.text().catch(() => null);
    return text !== null && text.length <= 65536 ? text : null;
  }

  // ── Endpoints ─────────────────────────────────────────────────────────────

  /** RFC 8414 metadata for this issuer. */
  function serverMetadata() {
    const methods = ["none", "client_secret_basic", "client_secret_post"];
    return {
      issuer,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      revocation_endpoint: `${origin}/oauth/revoke`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: methods,
      revocation_endpoint_auth_methods_supported: methods,
      scopes_supported: ["openid", "offline_access"],
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: true,
    };
  }

  async function authorize(query: URLSearchParams): Promise<Response> {
    // Before the consent page an error goes back only on a redirect set up in advance,
    // so this server cannot bounce a person to any address (RFC 9700 4.11.2).
    const client = await findClient(query.get("client_id"));
    const redirect = query.get("redirect_uri") ?? "";
    if (!client || !clientRedirect(client, redirect)) return oauthError("invalid_client");
    const state = query.get("state") ?? "";
    const goesBack = client.trusted.includes(redirect);
    const refuse = (error: string) =>
      goesBack ? new Response(null, { status: 302, headers: { ...noStore, location: toClient(redirect, state, { error }) } }) : oauthError(error);
    const resources = query.getAll("resource");
    if (query.get("response_type") !== "code") return refuse("unsupported_response_type");
    if (
      query.get("code_challenge_method") !== "S256" ||
      !/^[A-Za-z0-9_-]{43}$/.test(query.get("code_challenge") ?? "") ||
      resources.length > 1 ||
      (resources.length === 1 && resources[0] !== config.resource) ||
      state.length > 2048
    ) {
      return refuse("invalid_request");
    }
    const cookie = randomBytes(32).toString("base64url");
    const flight: Flight = {
      c: digest(client.id),
      n: client.name,
      r: redirect,
      s: state,
      p: query.get("code_challenge")!,
      b: digest(cookie),
      exp: now() + 600,
    };
    // A client set up in advance goes straight on; any other first gets the consent page,
    // so a sign-in the person already has cannot carry them to someone else's client unasked.
    const location = goesBack ? upstreamAuthorize(flight) : `${origin}/oauth/consent?t=${seal("consent", flight)}`;
    return new Response(null, { status: 302, headers: { ...noStore, location, "set-cookie": setCookie(cookie, 600) } });
  }

  function consentPage(query: URLSearchParams): Response {
    const token = query.get("t") ?? "";
    const flight = unseal<Flight>("consent", token);
    if (!flight) return restart("consent: no flight");
    const where = new URL(flight.r);
    const destination = where.protocol === "http:" ? "a program on this computer" : where.hostname;
    const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Connect sensorium</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#222}button{font:inherit;padding:.5rem 1rem;margin-right:.5rem}</style></head><body><form method="post" action="/oauth/approve"><h1>Connect sensorium</h1><p><strong>${esc(flight.n)}</strong> asks to read sensorium's telemetry with your account.</p><p>The sign-in goes to ${esc(destination)}.</p><input type="hidden" name="t" value="${esc(token)}"><button name="allow" value="no">Cancel</button><button name="allow" value="yes">Allow</button></form></body></html>`;
    return new Response(html, {
      headers: {
        ...noStore,
        "content-type": "text/html; charset=utf-8",
        // Browsers apply form-action to every redirect the Allow button starts: on to the issuer, and, when
        // the person is already signed in there, straight back through the callback to the client.
        "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${new URL(upstreamIssuer).origin} ${where.origin}; frame-ancestors 'none'; base-uri 'none'`,
        "x-frame-options": "DENY",
      },
    });
  }

  async function approve(req: Request): Promise<Response> {
    const text = await smallBody(req);
    const form = text === null ? null : new URLSearchParams(text);
    const flight = unseal<Flight>("consent", form?.get("t") || null);
    if (!form || !flight || req.headers.get("origin") !== origin || !sameBrowser(flight, req)) return oauthError("invalid_request");
    const location = form.get("allow") === "yes" ? upstreamAuthorize(flight) : toClient(flight.r, flight.s, { error: "access_denied" });
    return new Response(null, { status: 303, headers: { ...noStore, location } });
  }

  function callback(req: Request, query: URLSearchParams): Response {
    const flight = unseal<Flight>("state", query.get("state"));
    if (!flight) return restart("callback: no flight");
    if (!sameBrowser(flight, req)) return restart("callback: other browser");
    if (query.get("iss") !== upstreamIssuer) return restart("callback: issuer");
    const code = query.get("code");
    const error = query.get("error");
    const params: Record<string, string> = code
      ? { code: seal("code", { k: code, c: flight.c, r: flight.r, exp: now() + 300 } satisfies SealedCode) }
      : { error: error === "access_denied" ? error : "access_denied" };
    return new Response(null, {
      status: 302,
      headers: { ...noStore, location: toClient(flight.r, flight.s, params), "set-cookie": setCookie("", 0) },
    });
  }

  async function token(req: Request): Promise<Response> {
    const text = await smallBody(req);
    if (text === null) return oauthError("invalid_request");
    const form = new URLSearchParams(text);
    const client = await authenticate(req, form);
    if (!client) return oauthError("invalid_client", 401);
    const resources = form.getAll("resource");
    if (resources.length > 1 || (resources.length === 1 && resources[0] !== config.resource)) return oauthError("invalid_target");
    const grant = form.get("grant_type");
    if (grant === "authorization_code") {
      const code = unseal<SealedCode>("code", form.get("code"));
      const verifier = form.get("code_verifier") ?? "";
      if (
        !code ||
        !sameText(code.c, digest(client.id)) ||
        form.get("redirect_uri") !== code.r ||
        !clientRedirect(client, code.r) ||
        !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)
      ) {
        return oauthError("invalid_grant");
      }
      return upstream("token", { grant_type: grant, code: code.k, code_verifier: verifier, redirect_uri: callbackUrl });
    }
    if (grant === "refresh_token") {
      const refresh = form.get("refresh_token");
      if (!refresh) return oauthError("invalid_request");
      return upstream("token", { grant_type: grant, refresh_token: refresh });
    }
    return oauthError("unsupported_grant_type");
  }

  async function revoke(req: Request): Promise<Response> {
    const text = await smallBody(req);
    if (text === null) return oauthError("invalid_request");
    const form = new URLSearchParams(text);
    if (!(await authenticate(req, form))) return oauthError("invalid_client", 401);
    const value = form.get("token");
    if (!value) return oauthError("invalid_request");
    const hint = form.get("token_type_hint");
    return upstream("revoke", { token: value, ...(hint === "refresh_token" || hint === "access_token" ? { token_type_hint: hint } : {}) });
  }

  async function registerEndpoint(req: Request): Promise<Response> {
    const text = await smallBody(req);
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    const result = register(body);
    if (!result.ok) return oauthError(result.error);
    return Response.json(result.client, { status: 201, headers: noStore });
  }

  /** Answers an authorization server request, or undefined when the request is for something else. */
  async function handle(req: Request, url: URL): Promise<Response | undefined> {
    const path = url.pathname;
    const method = req.method;
    if (path === "/.well-known/oauth-authorization-server" || path.startsWith("/.well-known/oauth-authorization-server/")) {
      return method === "GET" ? Response.json(serverMetadata(), { headers: { "cache-control": "public, max-age=300", "access-control-allow-origin": "*" } }) : oauthError("invalid_request", 405);
    }
    if (!path.startsWith("/oauth/")) return undefined;
    if (path === "/oauth/authorize" && method === "GET") return authorize(url.searchParams);
    if (path === "/oauth/consent" && method === "GET") return consentPage(url.searchParams);
    if (path === "/oauth/approve" && method === "POST") return approve(req);
    if (path === "/oauth/callback" && method === "GET") return callback(req, url.searchParams);
    if (path === "/oauth/token" && method === "POST") return token(req);
    if (path === "/oauth/revoke" && method === "POST") return revoke(req);
    if (path === "/oauth/register" && method === "POST") return registerEndpoint(req);
    return Response.json({ error: "not found" }, { status: 404 });
  }

  return { issuer, handle, serverMetadata, register };
}
