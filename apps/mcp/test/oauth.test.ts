import { describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import type { Pool } from "@sensorium/db";
import { mcpAuthConfigFromEnv } from "../src/auth.js";
import { createOAuth, metadataDocumentUrl } from "../src/oauth.js";
import { createMcpApp } from "../src/server.js";

const ISSUER = "https://id.example.com/realms/lab";
const RESOURCE = "https://sensorium.example.com/mcp";
const ORIGIN = "https://sensorium.example.com";
const SECRET = "a-test-secret-that-is-long-enough-to-pass";
const CIMD = "https://client.example.org/oauth/metadata.json";

/** A fake issuer and metadata host: records what the facade sends upstream. */
function fakeFetch(doc: Record<string, unknown> | null = null) {
  const calls: { url: string; body: URLSearchParams | null }[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: init?.body ? new URLSearchParams(String(init.body)) : null });
    if (url === CIMD) return doc ? Response.json(doc) : new Response("no", { status: 404 });
    if (url.endsWith("/protocol/openid-connect/token")) {
      return Response.json({ access_token: "at", refresh_token: "rt", token_type: "Bearer", expires_in: 300 });
    }
    if (url.endsWith("/protocol/openid-connect/revoke")) return new Response(null, { status: 200 });
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
  return { fn, calls };
}

function oauthFor(doc: Record<string, unknown> | null = null, trustedRedirects: string[] = []) {
  const fake = fakeFetch(doc);
  const oauth = createOAuth({ issuer: ISSUER, resource: RESOURCE, upstreamClient: "sensorium-mcp", secret: SECRET, trustedRedirects, fetch: fake.fn });
  const call = async (path: string, init: RequestInit = {}) => {
    const url = new URL(`${ORIGIN}${path}`);
    return (await oauth.handle(new Request(url, init), url))!;
  };
  return { oauth, call, calls: fake.calls };
}

const verifier = randomBytes(32).toString("base64url");
const challenge = createHash("sha256").update(verifier).digest("base64url");

function authorizeQuery(clientId: string, redirect: string) {
  return new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect, state: "st", code_challenge: challenge, code_challenge_method: "S256", resource: RESOURCE });
}

const cookieOf = (res: Response) => res.headers.get("set-cookie")!.split(";")[0]!;

/** authorize, consent, approve, then the issuer's callback: the code the client receives. */
async function signIn(call: ReturnType<typeof oauthFor>["call"], clientId: string, redirect: string, consent = true) {
  const start = await call(`/oauth/authorize?${authorizeQuery(clientId, redirect)}`);
  expect(start.status).toBe(302);
  const cookie = cookieOf(start);
  let upstream = start.headers.get("location")!;
  if (consent) {
    expect(upstream).toStartWith(`${ORIGIN}/oauth/consent?t=`);
    const page = await call(new URL(upstream).pathname + new URL(upstream).search);
    expect(await page.text()).toContain("Allow");
    // The Allow button redirects on to the issuer and, with a sign-in there already, back to the client.
    const formAction = /form-action ([^;]+)/.exec(page.headers.get("content-security-policy") ?? "")?.[1].split(" ");
    expect(formAction).toEqual(["'self'", new URL(ISSUER).origin, new URL(redirect).origin]);
    const t = new URL(upstream).searchParams.get("t")!;
    const approved = await call("/oauth/approve", { method: "POST", headers: { origin: ORIGIN, cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ t, allow: "yes" }).toString() });
    expect(approved.status).toBe(303);
    upstream = approved.headers.get("location")!;
  }
  const at = new URL(upstream);
  expect(at.origin + at.pathname).toBe(`${ISSUER}/protocol/openid-connect/auth`);
  expect(at.searchParams.get("client_id")).toBe("sensorium-mcp");
  expect(at.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/oauth/callback`);
  expect(at.searchParams.get("code_challenge")).toBe(challenge);
  const back = await call(`/oauth/callback?${new URLSearchParams({ code: "kc-code", state: at.searchParams.get("state")!, iss: ISSUER })}`, { headers: { cookie } });
  expect(back.status).toBe(302);
  const to = new URL(back.headers.get("location")!);
  expect(to.origin + to.pathname).toBe(redirect);
  expect(to.searchParams.get("state")).toBe("st");
  expect(to.searchParams.get("iss")).toBe(ORIGIN);
  return { code: to.searchParams.get("code")!, cookie, state: at.searchParams.get("state")! };
}

function tokenRequest(clientId: string, code: string, redirect: string, codeVerifier = verifier) {
  return { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, code, redirect_uri: redirect, code_verifier: codeVerifier, resource: RESOURCE }).toString() };
}

describe("oauth facade", () => {
  test("the metadata advertises client ID metadata documents and public clients", async () => {
    const { call } = oauthFor();
    const res = await call("/.well-known/oauth-authorization-server");
    expect(await res.json()).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/authorize`,
      client_id_metadata_document_supported: true,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: expect.arrayContaining(["none"]),
    });
  });

  test("a client ID metadata document signs in with consent, and the code goes upstream with the client's verifier", async () => {
    const redirect = "https://client.example.org/callback";
    const { call, calls } = oauthFor({ client_id: CIMD, client_name: "Example", redirect_uris: [redirect] });
    const { code } = await signIn(call, CIMD, redirect);
    const res = await call("/oauth/token", tokenRequest(CIMD, code, redirect));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ access_token: "at" });
    const sent = calls.find((c) => c.url.endsWith("/token"))!.body!;
    expect(sent.get("code")).toBe("kc-code");
    expect(sent.get("code_verifier")).toBe(verifier);
    expect(sent.get("redirect_uri")).toBe(`${ORIGIN}/oauth/callback`);
    expect(sent.get("client_id")).toBe("sensorium-mcp");
  });

  test("a metadata document's loopback callback matches on any port, as native clients pick one", async () => {
    const { call } = oauthFor({ client_id: CIMD, client_name: "Native", redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"] });
    const redirect = "http://localhost:52811/callback";
    const { code } = await signIn(call, CIMD, redirect);
    expect((await call("/oauth/token", tokenRequest(CIMD, code, redirect))).status).toBe(200);
    for (const other of ["http://localhost:52811/elsewhere", "http://127.0.0.1:52811/callback?x=1", "https://localhost:52811/callback"]) {
      expect((await call(`/oauth/authorize?${authorizeQuery(CIMD, other)}`)).status).toBe(400);
    }
  });

  test("a metadata document that names another id, or a callback on another site, is refused", async () => {
    const wrongId = oauthFor({ client_id: "https://evil.example.net/x", redirect_uris: ["https://client.example.org/callback"] });
    expect((await wrongId.call(`/oauth/authorize?${authorizeQuery(CIMD, "https://client.example.org/callback")}`)).status).toBe(400);
    const otherSite = oauthFor({ client_id: CIMD, redirect_uris: ["https://evil.example.net/callback"] });
    expect((await otherSite.call(`/oauth/authorize?${authorizeQuery(CIMD, "https://evil.example.net/callback")}`)).status).toBe(400);
    const missing = oauthFor(null);
    expect((await missing.call(`/oauth/authorize?${authorizeQuery(CIMD, "https://client.example.org/callback")}`)).status).toBe(400);
  });

  test("a metadata document URL must be plain https with a path", () => {
    expect(metadataDocumentUrl(CIMD)).not.toBeNull();
    for (const bad of ["http://client.example.org/m", "https://client.example.org/", "https://10.0.0.1/m", "https://localhost/m", "https://a.example.org:8443/m", "https://u:p@a.example.org/m", "https://a.example.org/m#x"]) {
      expect(metadataDocumentUrl(bad)).toBeNull();
    }
  });

  test("dynamic registration returns a sealed id that signs in; another redirect or verifier is refused", async () => {
    const { call } = oauthFor();
    const redirect = "http://127.0.0.1:43123/callback";
    const reg = await call("/oauth/register", { method: "POST", body: JSON.stringify({ client_name: "cli", redirect_uris: [redirect] }) });
    expect(reg.status).toBe(201);
    const { client_id } = (await reg.json()) as { client_id: string };
    expect(client_id).toStartWith("smc_");
    const { code } = await signIn(call, client_id, redirect);
    expect((await call("/oauth/token", tokenRequest(client_id, code, "http://127.0.0.1:9/callback"))).status).toBe(400);
    expect((await call("/oauth/token", tokenRequest(client_id, code, redirect, "short"))).status).toBe(400);
    expect((await call("/oauth/token", tokenRequest(client_id, code, redirect))).status).toBe(200);
    const bad = await call("/oauth/register", { method: "POST", body: JSON.stringify({ redirect_uris: ["https://evil.example.net/cb"] }) });
    expect(await bad.json()).toEqual({ error: "invalid_redirect_uri" });
  });

  test("the preset client on a trusted redirect skips the consent page", async () => {
    const redirect = "https://claude.ai/api/mcp/auth_callback";
    const { call } = oauthFor(null, [redirect]);
    await signIn(call, "sensorium-mcp", redirect, false);
  });

  test("the callback is refused from another browser or another issuer, and consent needs this site's form", async () => {
    const redirect = "http://localhost:3999/callback";
    const { call } = oauthFor();
    const reg = (await (await call("/oauth/register", { method: "POST", body: JSON.stringify({ redirect_uris: [redirect] }) })).json()) as { client_id: string };
    const { state, cookie } = await signIn(call, reg.client_id, redirect);
    expect((await call(`/oauth/callback?${new URLSearchParams({ code: "c", state, iss: ISSUER })}`, { headers: { cookie: "sensorium-mcp-oauth=x" } })).status).toBe(400);
    expect((await call(`/oauth/callback?${new URLSearchParams({ code: "c", state, iss: "https://evil.example.net" })}`, { headers: { cookie } })).status).toBe(400);
    const start = await call(`/oauth/authorize?${authorizeQuery(reg.client_id, redirect)}`);
    const t = new URL(start.headers.get("location")!).searchParams.get("t")!;
    const forged = await call("/oauth/approve", { method: "POST", headers: { origin: "https://evil.example.net", cookie: cookieOf(start) }, body: new URLSearchParams({ t, allow: "yes" }).toString() });
    expect(forged.status).toBe(400);
  });

  test("refresh goes upstream as the upstream client", async () => {
    const { call, calls } = oauthFor();
    const res = await call("/oauth/token", { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", client_id: "sensorium-mcp", refresh_token: "rt" }).toString() });
    expect(res.status).toBe(200);
    expect(calls.at(-1)!.body!.get("refresh_token")).toBe("rt");
  });
});

describe("server with the facade", () => {
  const env = {
    SENSORIUM_MCP_OIDC_ISSUER: ISSUER,
    SENSORIUM_MCP_RESOURCE: RESOURCE,
    SENSORIUM_MCP_OIDC_CLIENT_IDS: "sensorium-mcp",
    SENSORIUM_MCP_OIDC_ROLE: "*",
  };
  const fakePool = { query: async () => ({ rows: [] }) } as unknown as Pool;

  test("the protected resource metadata names this server as the authorization server", async () => {
    const app = createMcpApp(fakePool, mcpAuthConfigFromEnv({ ...env, SENSORIUM_MCP_OAUTH_SECRET: SECRET }));
    const prm = await app.fetch(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`));
    expect(await prm.json()).toMatchObject({ resource: RESOURCE, authorization_servers: [ORIGIN] });
    const asm = await app.fetch(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`));
    expect(await asm.json()).toMatchObject({ issuer: ORIGIN, client_id_metadata_document_supported: true });
  });

  test("without the secret nothing changes: the metadata names the issuer and /oauth is not served", async () => {
    const app = createMcpApp(fakePool, mcpAuthConfigFromEnv(env));
    const prm = await app.fetch(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`));
    expect(await prm.json()).toMatchObject({ authorization_servers: [ISSUER] });
    expect((await app.fetch(new Request(`${ORIGIN}/oauth/register`, { method: "POST", body: "{}" }))).status).toBe(404);
  });

  test("a short secret is refused at start", () => {
    expect(() => mcpAuthConfigFromEnv({ ...env, SENSORIUM_MCP_OAUTH_SECRET: "short" })).toThrow(/32 characters/);
  });
});
