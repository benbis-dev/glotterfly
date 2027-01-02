import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  SignJWT,
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  jwtVerify,
  type JWTVerifyGetKey,
} from "jose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { REQUIRED_DIRECT_SCOPE } from "../../packages/auth-siwc/src/constants";
import { NativeHostSession } from "../../packages/native-host/src/host";
import {
  NATIVE_REQUIRED_DIRECT_SCOPE,
  SyntheticExchangeError,
  type SyntheticAuthConfig,
  type SyntheticOAuthProvider,
} from "../../packages/native-host/src/oauth";
import type { HostMessage } from "../../packages/native-host/src/protocol";
import { SyntheticAccountStore } from "../../packages/native-host/src/synthetic-account-store";

// Slice 2 witness suite. The fake provider below is test-only: it runs
// on 127.0.0.1 with synthetic keys, codes and tokens, and no test here
// touches a real provider, account or credential. The browser is
// simulated with real HTTP requests to the real loopback listener the
// host binds, following the provider redirect exactly as a browser
// would. Identity validation uses the reviewed jose library against a
// synthetic local JWKS, never a hand-rolled verifier.

const CLIENT_ID = "synthetic-client";
const ISSUER = "https://synthetic.invalid";
const SUBJECT = "synthetic-subject";

type IdentityMode =
  "ok" | "bad_nonce" | "wrong_audience" | "multi_audience" | "expired" | "bad_signature";
type ExchangeMode = "ok" | "invalid_grant" | "drop" | "delay";

let signingKey: CryptoKey;
let otherKey: CryptoKey;
let localJwks: JWTVerifyGetKey;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  signingKey = pair.privateKey;
  otherKey = (await generateKeyPair("RS256")).privateKey;
  const jwk = await exportJWK(pair.publicKey);
  localJwks = createLocalJWKSet({
    keys: [{ ...jwk, kid: "synthetic-key", alg: "RS256", use: "sig" }],
  });
});

interface PendingCode {
  nonce: string;
  challenge: string;
  redirectUri: string;
  used: boolean;
}

class FakeProvider {
  authorizeHits = 0;
  tokenHits = 0;
  denyAuthorize = false;
  identityMode: IdentityMode = "ok";
  exchangeMode: ExchangeMode = "ok";
  scope = `openid profile ${REQUIRED_DIRECT_SCOPE}`;
  lastAuthorizeParams: URLSearchParams | null = null;
  lastTokenForm: URLSearchParams | null = null;
  lastAccessToken = "";
  lastIdToken = "";
  private readonly codes = new Map<string, PendingCode>();
  private codeCounter = 0;
  private server: Server | null = null;
  port = 0;

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      void this.handle(req.url ?? "", req.method ?? "", req, res);
    });
    await new Promise<void>((resolve) => {
      this.server?.listen(0, "127.0.0.1", resolve);
    });
    this.port = (this.server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server === null) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }

  get authorizationEndpoint(): string {
    return `http://127.0.0.1:${String(this.port)}/authorize`;
  }

  asProvider(): SyntheticOAuthProvider {
    return {
      clientId: CLIENT_ID,
      authorizationEndpoint: this.authorizationEndpoint,
      exchange: async (input) => {
        const response = await fetch(`http://127.0.0.1:${String(this.port)}/token`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            client_id: input.clientId,
            code: input.code,
            code_verifier: input.codeVerifier,
            redirect_uri: input.redirectUri,
          }),
          redirect: "error",
          signal: input.signal,
        });
        const payload: unknown = await response.json().catch(() => null);
        if (!response.ok) {
          const definitive =
            typeof payload === "object" &&
            payload !== null &&
            (payload as Record<string, unknown>)["error"] === "invalid_grant";
          throw new SyntheticExchangeError(definitive);
        }
        const wire = payload as Record<string, unknown>;
        return {
          accessToken: wire["access_token"],
          idToken: wire["id_token"],
          tokenType: wire["token_type"],
          expiresInSeconds: wire["expires_in"],
          scope: wire["scope"],
        };
      },
    };
  }

  private async handle(
    target: string,
    method: string,
    req: AsyncIterable<Buffer>,
    res: {
      writeHead: (status: number, headers: Record<string, string>) => void;
      end: (body?: string) => void;
      on: (event: string, listener: () => void) => void;
    },
  ): Promise<void> {
    const url = new URL(target, `http://127.0.0.1:${String(this.port)}`);
    if (url.pathname === "/authorize" && method === "GET") {
      this.authorizeHits += 1;
      this.lastAuthorizeParams = url.searchParams;
      const redirectUri = url.searchParams.get("redirect_uri") ?? "";
      const state = url.searchParams.get("state") ?? "";
      const valid =
        url.searchParams.get("response_type") === "code" &&
        url.searchParams.get("client_id") === CLIENT_ID &&
        /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/.test(redirectUri) &&
        state.length >= 20 &&
        (url.searchParams.get("nonce") ?? "").length >= 20 &&
        (url.searchParams.get("code_challenge") ?? "").length >= 20 &&
        url.searchParams.get("code_challenge_method") === "S256" &&
        (url.searchParams.get("scope") ?? "").split(" ").includes(REQUIRED_DIRECT_SCOPE);
      if (!valid) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_request" }));
        return;
      }
      const back = new URL(redirectUri);
      back.searchParams.set("state", state);
      if (this.denyAuthorize) {
        back.searchParams.set("error", "access_denied");
      } else {
        this.codeCounter += 1;
        const code = `synthetic-code-${String(this.codeCounter)}`;
        this.codes.set(code, {
          nonce: url.searchParams.get("nonce") ?? "",
          challenge: url.searchParams.get("code_challenge") ?? "",
          redirectUri,
          used: false,
        });
        back.searchParams.set("code", code);
        back.searchParams.set("client_id", CLIENT_ID);
      }
      res.writeHead(302, { Location: back.toString() });
      res.end();
      return;
    }
    if (url.pathname === "/token" && method === "POST") {
      this.tokenHits += 1;
      let body = "";
      for await (const chunk of req) body += chunk.toString("utf8");
      const form = new URLSearchParams(body);
      this.lastTokenForm = form;
      if (this.exchangeMode === "drop") {
        // Simulate a transport failure after the code was sent.
        const socket = (req as unknown as { socket: { destroy: () => void } }).socket;
        socket.destroy();
        return;
      }
      if (this.exchangeMode === "delay") {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 5_000);
          res.on("close", () => {
            clearTimeout(timer);
            resolve();
          });
        });
        return;
      }
      const reject = (): void => {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_grant" }));
      };
      if (this.exchangeMode === "invalid_grant") {
        reject();
        return;
      }
      const code = form.get("code") ?? "";
      const pending = this.codes.get(code);
      if (pending === undefined || pending.used) {
        reject();
        return;
      }
      // One presentation only, whatever the outcome.
      pending.used = true;
      const verifier = form.get("code_verifier") ?? "";
      const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");
      if (
        form.get("grant_type") !== "authorization_code" ||
        form.get("client_id") !== CLIENT_ID ||
        form.get("redirect_uri") !== pending.redirectUri ||
        challenge !== pending.challenge
      ) {
        reject();
        return;
      }
      const nowSeconds = Math.floor(Date.now() / 1000);
      const expired = this.identityMode === "expired";
      this.lastAccessToken = `synthetic-access-${code}`;
      this.lastIdToken = await new SignJWT({
        nonce: this.identityMode === "bad_nonce" ? "wrong-nonce-value-000000" : pending.nonce,
      })
        .setProtectedHeader({ alg: "RS256", kid: "synthetic-key" })
        .setIssuer(ISSUER)
        .setAudience(
          this.identityMode === "wrong_audience"
            ? "other-client"
            : this.identityMode === "multi_audience"
              ? [CLIENT_ID, "other-client"]
              : CLIENT_ID,
        )
        .setSubject(SUBJECT)
        .setIssuedAt(expired ? nowSeconds - 7_200 : nowSeconds)
        .setExpirationTime(expired ? nowSeconds - 3_600 : nowSeconds + 3_600)
        .sign(this.identityMode === "bad_signature" ? otherKey : signingKey);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          access_token: this.lastAccessToken,
          id_token: this.lastIdToken,
          token_type: "Bearer",
          expires_in: 3_600,
          scope: this.scope,
        }),
      );
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  }
}

class BrowserRecorder {
  readonly urls: string[] = [];
  private waiters: ((url: string) => void)[] = [];

  readonly open = (url: string): void => {
    this.urls.push(url);
    for (const waiter of this.waiters.splice(0)) waiter(url);
  };

  async urlAt(index: number): Promise<string> {
    const existing = this.urls[index];
    if (existing !== undefined) return existing;
    return new Promise<string>((resolve) => {
      this.waiters.push(resolve);
    });
  }
}

interface Session {
  host: NativeHostSession;
  messages: HostMessage[];
  browser: BrowserRecorder;
  provider: FakeProvider;
}

const sessions: Session[] = [];
const providers: FakeProvider[] = [];

async function makeSession(
  overrides: Partial<SyntheticAuthConfig> = {},
  provider = new FakeProvider(),
  store?: SyntheticAccountStore,
): Promise<Session> {
  await provider.start();
  providers.push(provider);
  const messages: HostMessage[] = [];
  const browser = new BrowserRecorder();
  const host = new NativeHostSession(
    (message) => {
      messages.push(message);
    },
    {
      segmentDelayMs: 0,
      ...(store
        ? {
            syntheticAccount: {
              store,
              identity: { clientId: CLIENT_ID, subject: "ignored-fixture" },
              refreshSimulation: () => Promise.resolve("ok" as const),
            },
          }
        : {}),
      syntheticAuth: {
        provider: provider.asProvider(),
        openBrowser: browser.open,
        validateIdentity: async ({ idToken, nonce, clientId }) => {
          const { payload } = await jwtVerify(idToken, localJwks, {
            algorithms: ["RS256"],
            issuer: ISSUER,
            audience: clientId,
            requiredClaims: ["iss", "aud", "exp", "iat", "nonce", "sub"],
          });
          // Exact audience, mirroring packages/auth-siwc/src/oidc.ts:
          // the jose audience option only checks membership, so a
          // multi-audience token naming this client plus another
          // would pass it. Only a scalar or singleton-array audience
          // naming exactly this client is accepted.
          const audienceOk =
            payload.aud === clientId ||
            (Array.isArray(payload.aud) && payload.aud.length === 1 && payload.aud[0] === clientId);
          if (
            !audienceOk ||
            payload["nonce"] !== nonce ||
            typeof payload.sub !== "string" ||
            !payload.sub
          ) {
            throw new Error("identity mismatch");
          }
          return { subject: payload.sub };
        },
        ...overrides,
      },
    },
  );
  const session = { host, messages, browser, provider };
  sessions.push(session);
  await host.handle({
    v: 1,
    id: "hello-1",
    op: "hello",
    client: "glotterfly-fixture",
    protocol: 1,
  });
  return session;
}

afterEach(async () => {
  for (const session of sessions.splice(0)) session.host.dispose();
  for (const provider of providers.splice(0)) await provider.close();
});

function terminal(messages: HostMessage[], id: string): HostMessage | undefined {
  return messages.find((m) => m.id === id && m.event !== "chunk");
}

async function startAuth(session: Session, id = "a1", urlIndex = 0) {
  const pending = session.host.handle({ v: 1, id, op: "auth.start" });
  const authorizeUrl = await session.browser.urlAt(urlIndex);
  return { pending, authorizeUrl };
}

/** Act as the browser: provider authorize page, then its redirect. */
async function driveBrowser(authorizeUrl: string): Promise<Response> {
  const authorize = await fetch(authorizeUrl, { redirect: "manual" });
  expect(authorize.status).toBe(302);
  const location = authorize.headers.get("location");
  expect(location).not.toBeNull();
  return fetch(location ?? "");
}

function callbackParts(authorizeUrl: string): { redirectUri: string; state: string } {
  const url = new URL(authorizeUrl);
  return {
    redirectUri: url.searchParams.get("redirect_uri") ?? "",
    state: url.searchParams.get("state") ?? "",
  };
}

function rawRequest(options: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => {
          body += chunk.toString("utf8");
        });
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, body });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("synthetic native OAuth", () => {
  it.each(["success", "logout", "reset", "bad_nonce", "wrong_client"])(
    "binds only validated identity to the original store attempt: %s",
    async (scenario) => {
      const directory = mkdtempSync(join(tmpdir(), "glotterfly-oauth-store-"));
      try {
        const expectedClientId = scenario === "wrong_client" ? "other-client" : CLIENT_ID;
        const store = new SyntheticAccountStore({ directory, expectedClientId });
        const provider = new FakeProvider();
        if (scenario === "bad_nonce") provider.identityMode = "bad_nonce";
        const session = await makeSession({}, provider, store);
        const { pending, authorizeUrl } = await startAuth(session);
        const initial = store.status();
        expect(initial.hostId).toBeTypeOf("string");
        if (scenario === "logout") await store.signOut();
        if (scenario === "reset") {
          rmSync(directory, { recursive: true });
          const replacement = await store.beginSignIn();
          expect(replacement.revision).toBe(initial.revision);
          expect(replacement.hostId).not.toBe(initial.hostId);
        }
        await driveBrowser(authorizeUrl);
        await pending;
        const result = terminal(session.messages, "a1");
        if (scenario === "success") {
          expect(result).toMatchObject({ signedIn: true, generation: 1 });
          expect(store.status().authority).toMatchObject({ clientId: CLIENT_ID, subject: SUBJECT });
        } else {
          expect(store.status().authority).toBeNull();
          const code =
            scenario === "bad_nonce"
              ? "auth_identity_failed"
              : scenario === "wrong_client"
                ? "store_unavailable"
                : "auth_commit_stale";
          expect(result).toMatchObject({ event: "error", terminal: "failed", code });
        }
        await session.host.handle({ v: 1, id: "s1", op: "status" });
        const wire = JSON.stringify(session.messages);
        for (const value of [SUBJECT, CLIENT_ID, String(initial.hostId), "revision", "authority"]) {
          expect(wire).not.toContain(value);
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it("IPC logout cancels the replacement OAuth attempt and clears stored authority", async () => {
    const directory = mkdtempSync(join(tmpdir(), "glotterfly-oauth-store-"));
    try {
      const store = new SyntheticAccountStore({ directory, expectedClientId: CLIENT_ID });
      await store.signIn({ clientId: CLIENT_ID, subject: SUBJECT });
      const session = await makeSession({}, new FakeProvider(), store);
      const first = await startAuth(session, "a1", 0);
      const second = await startAuth(session, "a2", 1);
      await first.pending;
      expect(terminal(session.messages, "a1")).toMatchObject({ code: "auth_replaced" });
      await session.host.handle({ v: 1, id: "l1", op: "logout" });
      await second.pending;
      expect(terminal(session.messages, "a2")).toMatchObject({ code: "auth_logout" });
      expect(terminal(session.messages, "l1")).toMatchObject({ outcome: "cleared" });
      expect(store.status()).toMatchObject({ state: "signed_out", authority: null });
      expect(session.provider.tokenHits).toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("pins the required direct scope to the auth-siwc constant", () => {
    expect(NATIVE_REQUIRED_DIRECT_SCOPE).toBe(REQUIRED_DIRECT_SCOPE);
  });

  it("completes end to end over a real loopback listener with nothing secret on IPC", async () => {
    const session = await makeSession();
    expect(session.messages[0]).toMatchObject({
      capabilities: ["fake-translate", "synthetic-auth"],
      signedIn: false,
    });
    const { pending, authorizeUrl } = await startAuth(session);
    const authorize = new URL(authorizeUrl);
    expect(authorize.origin).toBe(session.provider.authorizationEndpoint.replace("/authorize", ""));
    expect([...authorize.searchParams.keys()].sort()).toEqual([
      "client_id",
      "code_challenge",
      "code_challenge_method",
      "nonce",
      "redirect_uri",
      "response_type",
      "scope",
      "state",
    ]);
    const { redirectUri, state } = callbackParts(authorizeUrl);
    expect(redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);

    await session.host.handle({ v: 1, id: "s1", op: "status" });
    expect(terminal(session.messages, "s1")).toMatchObject({
      signedIn: false,
      authPending: true,
    });

    const callback = await driveBrowser(authorizeUrl);
    expect(callback.status).toBe(200);
    expect(callback.headers.get("cache-control")).toBe("no-store");
    expect(callback.headers.get("referrer-policy")).toBe("no-referrer");
    expect(callback.headers.get("content-security-policy")).toBe("default-src 'none'");
    const page = await callback.text();
    expect(page).toContain("Callback received");
    expect(page).not.toContain("Sign-in complete");
    expect(page).not.toContain(state);
    expect(page).not.toContain("synthetic-code");

    await pending;
    expect(terminal(session.messages, "a1")).toMatchObject({
      event: "result",
      terminal: "completed",
      signedIn: true,
    });
    expect(session.provider.authorizeHits).toBe(1);
    expect(session.provider.tokenHits).toBe(1);

    await session.host.handle({ v: 1, id: "s2", op: "status" });
    expect(terminal(session.messages, "s2")).toMatchObject({ signedIn: true, authPending: false });

    // Listener closed on completion: a duplicate callback cannot
    // trigger a second exchange.
    await expect(fetch(`${redirectUri}?code=synthetic-code-1&state=${state}`)).rejects.toThrow();
    expect(session.provider.tokenHits).toBe(1);

    const ipc = JSON.stringify(session.messages);
    const verifier = session.provider.lastTokenForm?.get("code_verifier") ?? "";
    for (const secret of [
      state,
      authorize.searchParams.get("nonce") ?? "",
      authorize.searchParams.get("code_challenge") ?? "",
      verifier,
      "synthetic-code-1",
      session.provider.lastAccessToken,
      session.provider.lastIdToken,
      authorizeUrl,
      SUBJECT,
    ]) {
      expect(secret.length).toBeGreaterThan(0);
      expect(ipc).not.toContain(secret);
    }
  });

  it("does not consume the attempt on wrong, missing or duplicate state", async () => {
    const session = await makeSession();
    const { pending, authorizeUrl } = await startAuth(session);
    const { redirectUri, state } = callbackParts(authorizeUrl);
    for (const query of [
      "code=x&state=wrong-state-value-00000000",
      "code=x",
      `code=x&state=${state}&state=${state}`,
      `code=x&state=${state}&state=wrong-state-value-00000000`,
    ]) {
      const response = await fetch(`${redirectUri}?${query}`);
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain(state);
    }
    expect(session.provider.tokenHits).toBe(0);
    const callback = await driveBrowser(authorizeUrl);
    expect(callback.status).toBe(200);
    await pending;
    expect(terminal(session.messages, "a1")).toMatchObject({ terminal: "completed" });
    expect(session.provider.tokenHits).toBe(1);
  });

  it("does not consume the attempt on wrong method, Host, path or oversize target", async () => {
    const session = await makeSession();
    const { pending, authorizeUrl } = await startAuth(session);
    const { redirectUri, state } = callbackParts(authorizeUrl);
    const port = Number(new URL(redirectUri).port);
    const goodPath = `/auth/callback?code=x&state=${state}`;
    expect((await rawRequest({ port, method: "POST", path: goodPath })).status).toBe(400);
    expect(
      (await rawRequest({ port, method: "GET", path: goodPath, headers: { Host: "evil.invalid" } }))
        .status,
    ).toBe(400);
    expect(
      (await rawRequest({ port, method: "GET", path: `/other?code=x&state=${state}` })).status,
    ).toBe(400);
    expect(
      (
        await rawRequest({
          port,
          method: "GET",
          path: `/auth/callback?code=${"x".repeat(9_000)}&state=${state}`,
        })
      ).status,
    ).toBe(400);
    expect(session.provider.tokenHits).toBe(0);
    const callback = await driveBrowser(authorizeUrl);
    expect(callback.status).toBe(200);
    await pending;
    expect(terminal(session.messages, "a1")).toMatchObject({ terminal: "completed" });
  });

  it("fails closed and closes the listener at the bad-attempt cap", async () => {
    const session = await makeSession({ maxBadAttempts: 2 });
    const { pending, authorizeUrl } = await startAuth(session);
    const { redirectUri, state } = callbackParts(authorizeUrl);
    expect((await fetch(`${redirectUri}?code=x&state=wrong-1`)).status).toBe(400);
    expect((await fetch(`${redirectUri}?code=x&state=wrong-2`)).status).toBe(400);
    await pending;
    expect(terminal(session.messages, "a1")).toMatchObject({
      event: "error",
      terminal: "failed",
      code: "auth_too_many_attempts",
    });
    await expect(fetch(`${redirectUri}?code=x&state=${state}`)).rejects.toThrow();
    expect(session.provider.tokenHits).toBe(0);
  });

  it("reports provider denial as cancelled and never exchanges", async () => {
    const provider = new FakeProvider();
    provider.denyAuthorize = true;
    const session = await makeSession({}, provider);
    const { pending, authorizeUrl } = await startAuth(session);
    const callback = await driveBrowser(authorizeUrl);
    expect(callback.status).toBe(400);
    expect(await callback.text()).not.toContain("access_denied");
    await pending;
    expect(terminal(session.messages, "a1")).toMatchObject({
      terminal: "cancelled",
      code: "auth_denied",
    });
    expect(provider.tokenHits).toBe(0);
  });

  const malformedCases: { name: string; query: (state: string) => string }[] = [
    { name: "code plus error", query: (s) => `code=x&error=access_denied&state=${s}` },
    { name: "missing code", query: (s) => `state=${s}` },
    { name: "unknown parameter", query: (s) => `code=x&state=${s}&next=https://evil.invalid` },
    { name: "duplicate code", query: (s) => `code=x&code=y&state=${s}` },
    { name: "wrong client id", query: (s) => `code=x&state=${s}&client_id=other-client` },
    { name: "oversize code", query: (s) => `code=${"x".repeat(513)}&state=${s}` },
    { name: "provider error", query: (s) => `error=server_error&state=${s}` },
  ];
  it.each(malformedCases)("fails closed on matching-state $name", async ({ query, name }) => {
    const session = await makeSession();
    const { pending, authorizeUrl } = await startAuth(session);
    const { redirectUri, state } = callbackParts(authorizeUrl);
    const response = await fetch(`${redirectUri}?${query(state)}`);
    expect(response.status).toBe(400);
    await pending;
    expect(terminal(session.messages, "a1")).toMatchObject({
      terminal: "failed",
      code: name === "provider error" ? "auth_provider_error" : "auth_malformed_callback",
    });
    expect(session.provider.tokenHits).toBe(0);
    await expect(fetch(`${redirectUri}?code=x&state=${state}`)).rejects.toThrow();
  });

  it("cancels a pending attempt and closes the listener", async () => {
    const session = await makeSession();
    const { pending, authorizeUrl } = await startAuth(session);
    const { redirectUri, state } = callbackParts(authorizeUrl);
    await session.host.handle({ v: 1, id: "c1", op: "auth.cancel" });
    expect(terminal(session.messages, "c1")).toMatchObject({ outcome: "cancelled" });
    await pending;
    expect(terminal(session.messages, "a1")).toMatchObject({
      terminal: "cancelled",
      code: "auth_cancelled",
    });
    await expect(fetch(`${redirectUri}?code=x&state=${state}`)).rejects.toThrow();
    await session.host.handle({ v: 1, id: "c2", op: "auth.cancel" });
    expect(terminal(session.messages, "c2")).toMatchObject({ outcome: "no_pending_auth" });
    expect(session.provider.tokenHits).toBe(0);
  });

  it("logout and dispose close a pending attempt with distinct cleanup", async () => {
    const first = await makeSession();
    const a = await startAuth(first);
    await first.host.handle({ v: 1, id: "l1", op: "logout" });
    await a.pending;
    expect(terminal(first.messages, "a1")).toMatchObject({
      terminal: "cancelled",
      code: "auth_logout",
    });
    expect(terminal(first.messages, "l1")).toMatchObject({ signedIn: false, generation: 1 });

    const second = await makeSession();
    const b = await startAuth(second);
    const { redirectUri, state } = callbackParts(b.authorizeUrl);
    second.host.dispose();
    await b.pending;
    expect(terminal(second.messages, "a1")).toBeUndefined();
    await expect(fetch(`${redirectUri}?code=x&state=${state}`)).rejects.toThrow();
  });

  it("times out a pending attempt and closes the listener", async () => {
    const session = await makeSession({ timeoutMs: 60 });
    const { pending, authorizeUrl } = await startAuth(session);
    const { redirectUri, state } = callbackParts(authorizeUrl);
    await pending;
    expect(terminal(session.messages, "a1")).toMatchObject({
      terminal: "failed",
      code: "auth_timeout",
    });
    await expect(fetch(`${redirectUri}?code=x&state=${state}`)).rejects.toThrow();
    expect(session.provider.tokenHits).toBe(0);
  });

  it("replaces a pending attempt; the old state dies and the new one completes", async () => {
    const session = await makeSession();
    const first = await startAuth(session, "a1", 0);
    const second = await startAuth(session, "a2", 1);
    await first.pending;
    expect(terminal(session.messages, "a1")).toMatchObject({
      terminal: "cancelled",
      code: "auth_replaced",
    });
    const old = callbackParts(first.authorizeUrl);
    const fresh = callbackParts(second.authorizeUrl);
    expect(fresh.state).not.toBe(old.state);
    // The old callback reaches a closed port, or the replacement
    // listener if the OS reused the port, where the old state is a
    // non-consuming bad attempt. Either way it cannot exchange.
    const oldHit = await fetch(`${old.redirectUri}?code=x&state=${old.state}`).catch(() => null);
    if (oldHit !== null) expect(oldHit.status).toBe(400);
    expect(session.provider.tokenHits).toBe(0);
    const callback = await driveBrowser(second.authorizeUrl);
    expect(callback.status).toBe(200);
    await second.pending;
    expect(terminal(session.messages, "a2")).toMatchObject({ terminal: "completed" });
    expect(session.provider.tokenHits).toBe(1);
  });

  it("fails before start on a port conflict without opening the browser", async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => {
      blocker.listen(0, "127.0.0.1", resolve);
    });
    const port = (blocker.address() as AddressInfo).port;
    try {
      const session = await makeSession({ listenPort: port });
      await session.host.handle({ v: 1, id: "a1", op: "auth.start" });
      expect(terminal(session.messages, "a1")).toMatchObject({
        terminal: "failed_before_start",
        code: "auth_listener_failed",
      });
      expect(session.browser.urls).toHaveLength(0);
      expect(session.provider.authorizeHits).toBe(0);
    } finally {
      blocker.closeAllConnections();
      await new Promise<void>((resolve) => {
        blocker.close(() => {
          resolve();
        });
      });
    }
  });

  it("refuses a non-loopback authorization endpoint before binding or opening", async () => {
    const provider = new FakeProvider();
    const session = await makeSession(
      {
        provider: {
          clientId: CLIENT_ID,
          authorizationEndpoint: "https://example.invalid/authorize",
          exchange: () => Promise.reject(new Error("must not be called")),
        },
      },
      provider,
    );
    await session.host.handle({ v: 1, id: "a1", op: "auth.start" });
    expect(terminal(session.messages, "a1")).toMatchObject({
      terminal: "failed_before_start",
      code: "auth_provider_invalid",
    });
    expect(session.browser.urls).toHaveLength(0);
  });

  it("fails before start when opening the browser fails, closing the listener", async () => {
    let seenUrl = "";
    const session = await makeSession({
      openBrowser: (url) => {
        seenUrl = url;
        throw new Error("no browser");
      },
    });
    await session.host.handle({ v: 1, id: "a1", op: "auth.start" });
    expect(terminal(session.messages, "a1")).toMatchObject({
      terminal: "failed_before_start",
      code: "auth_open_failed",
    });
    const { redirectUri, state } = callbackParts(seenUrl);
    await expect(fetch(`${redirectUri}?code=x&state=${state}`)).rejects.toThrow();
  });

  it("completes when the opener returns only after the callback arrived", async () => {
    // Regression: an opener that waits for navigation (as a real
    // browser launch-and-wait would) delivers the callback before it
    // returns. The verdict must be armed before opening, or the
    // consumed callback is lost and the attempt hangs to timeout.
    const session = await makeSession({
      timeoutMs: 5_000,
      openBrowser: async (url) => {
        const authorize = await fetch(url, { redirect: "manual" });
        const location = authorize.headers.get("location") ?? "";
        const callback = await fetch(location);
        expect(callback.status).toBe(200);
        await callback.text();
      },
    });
    await session.host.handle({ v: 1, id: "a1", op: "auth.start" });
    expect(terminal(session.messages, "a1")).toMatchObject({ terminal: "completed" });
    expect(session.provider.tokenHits).toBe(1);
  });

  it("reports a definitive exchange rejection once, with no retry", async () => {
    const provider = new FakeProvider();
    provider.exchangeMode = "invalid_grant";
    const session = await makeSession({}, provider);
    const { pending, authorizeUrl } = await startAuth(session);
    await driveBrowser(authorizeUrl);
    await pending;
    expect(terminal(session.messages, "a1")).toMatchObject({
      terminal: "failed",
      code: "auth_exchange_rejected",
    });
    expect(provider.tokenHits).toBe(1);
  });

  it("reports an exchange transport failure as outcome_unknown, with no retry", async () => {
    const provider = new FakeProvider();
    provider.exchangeMode = "drop";
    const session = await makeSession({}, provider);
    const { pending, authorizeUrl } = await startAuth(session);
    await driveBrowser(authorizeUrl);
    await pending;
    expect(terminal(session.messages, "a1")).toMatchObject({
      terminal: "outcome_unknown",
      code: "auth_exchange_unknown",
    });
    expect(provider.tokenHits).toBe(1);
    await session.host.handle({ v: 1, id: "s1", op: "status" });
    expect(terminal(session.messages, "s1")).toMatchObject({ signedIn: false });
  });

  it("cancels during a hung exchange without signing in or retrying", async () => {
    const provider = new FakeProvider();
    provider.exchangeMode = "delay";
    const session = await makeSession({}, provider);
    const { pending, authorizeUrl } = await startAuth(session);
    const callback = await driveBrowser(authorizeUrl);
    expect(callback.status).toBe(200);
    await vi.waitFor(() => {
      expect(provider.tokenHits).toBe(1);
    });
    await session.host.handle({ v: 1, id: "c1", op: "auth.cancel" });
    await pending;
    expect(terminal(session.messages, "a1")).toMatchObject({
      terminal: "cancelled",
      code: "auth_cancelled",
    });
    expect(provider.tokenHits).toBe(1);
    await session.host.handle({ v: 1, id: "s1", op: "status" });
    expect(terminal(session.messages, "s1")).toMatchObject({ signedIn: false });
  });

  it.each<IdentityMode>([
    "bad_nonce",
    "wrong_audience",
    "multi_audience",
    "expired",
    "bad_signature",
  ])("fails the identity gate on %s", async (mode) => {
    const provider = new FakeProvider();
    provider.identityMode = mode;
    const session = await makeSession({}, provider);
    const { pending, authorizeUrl } = await startAuth(session);
    await driveBrowser(authorizeUrl);
    await pending;
    expect(terminal(session.messages, "a1")).toMatchObject({
      terminal: "failed",
      code: "auth_identity_failed",
    });
    expect(provider.tokenHits).toBe(1);
    await session.host.handle({ v: 1, id: "s1", op: "status" });
    expect(terminal(session.messages, "s1")).toMatchObject({ signedIn: false });
  });

  it("fails when the granted scope lacks the direct scope", async () => {
    const provider = new FakeProvider();
    provider.scope = "openid profile";
    const session = await makeSession({}, provider);
    const { pending, authorizeUrl } = await startAuth(session);
    await driveBrowser(authorizeUrl);
    await pending;
    expect(terminal(session.messages, "a1")).toMatchObject({
      terminal: "failed",
      code: "auth_scope_missing",
    });
    expect(provider.tokenHits).toBe(1);
  });

  it("uses a fresh transaction per attempt and interleaves translation", async () => {
    const session = await makeSession();
    const first = await startAuth(session, "a1", 0);
    await session.host.handle({
      v: 1,
      id: "t1",
      op: "translate",
      targetLanguage: "fi",
      segments: [{ id: "a", text: "Hello" }],
    });
    expect(terminal(session.messages, "t1")).toMatchObject({ terminal: "completed" });
    await driveBrowser(first.authorizeUrl);
    await first.pending;
    const second = await startAuth(session, "a2", 1);
    await driveBrowser(second.authorizeUrl);
    await second.pending;
    expect(terminal(session.messages, "a2")).toMatchObject({ terminal: "completed" });
    const a = new URL(first.authorizeUrl).searchParams;
    const b = new URL(second.authorizeUrl).searchParams;
    expect(b.get("state")).not.toBe(a.get("state"));
    expect(b.get("nonce")).not.toBe(a.get("nonce"));
    expect(b.get("code_challenge")).not.toBe(a.get("code_challenge"));
    expect(session.provider.tokenHits).toBe(2);
  });

  it("binds the fake provider exchange to exact redirect, client and PKCE, once", async () => {
    const provider = new FakeProvider();
    await provider.start();
    providers.push(provider);
    const verifier = "synthetic-verifier-value-0123456789-abcdefghij";
    const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");
    const authorize = new URL(provider.authorizationEndpoint);
    authorize.searchParams.set("response_type", "code");
    authorize.searchParams.set("client_id", CLIENT_ID);
    authorize.searchParams.set("redirect_uri", "http://127.0.0.1:49152/auth/callback");
    authorize.searchParams.set("scope", `openid ${REQUIRED_DIRECT_SCOPE}`);
    authorize.searchParams.set("state", "synthetic-state-value-0123456789");
    authorize.searchParams.set("nonce", "synthetic-nonce-value-0123456789");
    authorize.searchParams.set("code_challenge", challenge);
    authorize.searchParams.set("code_challenge_method", "S256");
    const redirect = await fetch(authorize, { redirect: "manual" });
    const code = new URL(redirect.headers.get("location") ?? "").searchParams.get("code") ?? "";
    const token = (form: Record<string, string>): Promise<Response> =>
      fetch(`http://127.0.0.1:${String(provider.port)}/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(form),
      });
    const base = {
      grant_type: "authorization_code",
      client_id: CLIENT_ID,
      code,
      redirect_uri: "http://127.0.0.1:49152/auth/callback",
    };
    expect((await token({ ...base, code_verifier: "wrong-verifier" })).status).toBe(400);
    // The code was presented once; even the correct verifier now fails.
    expect((await token({ ...base, code_verifier: verifier })).status).toBe(400);
    expect(provider.tokenHits).toBe(2);
  });

  it("keeps auth unavailable in a session without the synthetic seam", async () => {
    const messages: HostMessage[] = [];
    const host = new NativeHostSession(
      (message) => {
        messages.push(message);
      },
      { segmentDelayMs: 0 },
    );
    await host.handle({ v: 1, id: "h1", op: "hello", client: "glotterfly-fixture", protocol: 1 });
    await host.handle({ v: 1, id: "a1", op: "auth.start" });
    await host.handle({ v: 1, id: "a2", op: "auth.cancel" });
    expect(messages[0]).toMatchObject({ capabilities: ["fake-translate"] });
    expect(messages.slice(1)).toMatchObject([
      { id: "a1", code: "auth_unavailable", terminal: "failed_before_start" },
      { id: "a2", code: "auth_unavailable", terminal: "failed_before_start" },
    ]);
    host.dispose();
  });
  it("never opens the browser when cancel lands while the listener binds", async () => {
    const session = await makeSession();
    // No await between start and cancel: the cancel aborts the attempt
    // while run() is still awaiting server.listen, before any opener
    // side effect may happen.
    const pending = session.host.handle({ v: 1, id: "a1", op: "auth.start" });
    await session.host.handle({ v: 1, id: "c1", op: "auth.cancel" });
    await pending;
    expect(terminal(session.messages, "c1")).toMatchObject({ outcome: "cancelled" });
    expect(terminal(session.messages, "a1")).toMatchObject({
      terminal: "cancelled",
      code: "auth_cancelled",
    });
    expect(session.browser.urls).toHaveLength(0);
    expect(session.provider.authorizeHits).toBe(0);
    expect(session.provider.tokenHits).toBe(0);
  });

  it("never opens the browser for an attempt replaced while its listener binds", async () => {
    const session = await makeSession();
    const first = session.host.handle({ v: 1, id: "a1", op: "auth.start" });
    const second = session.host.handle({ v: 1, id: "a2", op: "auth.start" });
    const authorizeUrl = await session.browser.urlAt(0);
    await first;
    expect(terminal(session.messages, "a1")).toMatchObject({
      terminal: "cancelled",
      code: "auth_replaced",
    });
    const callback = await driveBrowser(authorizeUrl);
    expect(callback.status).toBe(200);
    await second;
    expect(terminal(session.messages, "a2")).toMatchObject({ terminal: "completed" });
    // Only the replacement attempt ever opened the browser.
    expect(session.browser.urls).toHaveLength(1);
    expect(session.provider.tokenHits).toBe(1);
  });

  it("bounds a noncooperative exchange at the deadline as outcome_unknown", async () => {
    const provider = new FakeProvider();
    let exchangeCalls = 0;
    const session = await makeSession(
      {
        exchangeTimeoutMs: 250,
        provider: {
          clientId: CLIENT_ID,
          get authorizationEndpoint(): string {
            return provider.authorizationEndpoint;
          },
          exchange: () => {
            exchangeCalls += 1;
            // Never settles and ignores the abort signal entirely.
            return new Promise<never>(() => undefined);
          },
        },
      },
      provider,
    );
    const { pending, authorizeUrl } = await startAuth(session);
    const callback = await driveBrowser(authorizeUrl);
    expect(callback.status).toBe(200);
    await pending;
    expect(terminal(session.messages, "a1")).toMatchObject({
      terminal: "outcome_unknown",
      code: "auth_exchange_unknown",
    });
    expect(session.messages.filter((m) => m.id === "a1")).toHaveLength(1);
    expect(exchangeCalls).toBe(1);
    await session.host.handle({ v: 1, id: "s1", op: "status" });
    expect(terminal(session.messages, "s1")).toMatchObject({ signedIn: false });
  });

  it("cancels a noncooperative exchange without waiting for the deadline", async () => {
    const provider = new FakeProvider();
    let exchangeCalls = 0;
    let entered: () => void = () => undefined;
    const exchangeEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const session = await makeSession(
      {
        exchangeTimeoutMs: 5_000,
        provider: {
          clientId: CLIENT_ID,
          get authorizationEndpoint(): string {
            return provider.authorizationEndpoint;
          },
          exchange: () => {
            exchangeCalls += 1;
            entered();
            return new Promise<never>(() => undefined);
          },
        },
      },
      provider,
    );
    const { pending, authorizeUrl } = await startAuth(session);
    await driveBrowser(authorizeUrl);
    await exchangeEntered;
    await session.host.handle({ v: 1, id: "c1", op: "auth.cancel" });
    await pending;
    expect(terminal(session.messages, "a1")).toMatchObject({
      terminal: "cancelled",
      code: "auth_cancelled",
    });
    expect(session.messages.filter((m) => m.id === "a1")).toHaveLength(1);
    expect(exchangeCalls).toBe(1);
    await session.host.handle({ v: 1, id: "s1", op: "status" });
    expect(terminal(session.messages, "s1")).toMatchObject({ signedIn: false });
  });

  it("bounds a noncooperative identity validator at the deadline", async () => {
    let validatorCalls = 0;
    const session = await makeSession({
      exchangeTimeoutMs: 250,
      validateIdentity: () => {
        validatorCalls += 1;
        return new Promise<never>(() => undefined);
      },
    });
    const { pending, authorizeUrl } = await startAuth(session);
    await driveBrowser(authorizeUrl);
    await pending;
    expect(terminal(session.messages, "a1")).toMatchObject({
      terminal: "failed",
      code: "auth_identity_failed",
    });
    expect(session.messages.filter((m) => m.id === "a1")).toHaveLength(1);
    expect(validatorCalls).toBe(1);
    expect(session.provider.tokenHits).toBe(1);
    await session.host.handle({ v: 1, id: "s1", op: "status" });
    expect(terminal(session.messages, "s1")).toMatchObject({ signedIn: false });
  });

  it("cancels a noncooperative identity validator without waiting for the deadline", async () => {
    let entered: () => void = () => undefined;
    const validatorEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const session = await makeSession({
      exchangeTimeoutMs: 5_000,
      validateIdentity: () => {
        entered();
        return new Promise<never>(() => undefined);
      },
    });
    const { pending, authorizeUrl } = await startAuth(session);
    await driveBrowser(authorizeUrl);
    await validatorEntered;
    await session.host.handle({ v: 1, id: "c1", op: "auth.cancel" });
    await pending;
    expect(terminal(session.messages, "a1")).toMatchObject({
      terminal: "cancelled",
      code: "auth_cancelled",
    });
    expect(session.messages.filter((m) => m.id === "a1")).toHaveLength(1);
    await session.host.handle({ v: 1, id: "s1", op: "status" });
    expect(terminal(session.messages, "s1")).toMatchObject({ signedIn: false });
  });

  it("rejects alternate raw callback paths without consuming the attempt", async () => {
    const session = await makeSession();
    const { pending, authorizeUrl } = await startAuth(session);
    const { redirectUri, state } = callbackParts(authorizeUrl);
    const port = Number(new URL(redirectUri).port);
    // Raw request targets a normalizing URL parser would rewrite into
    // the exact callback path, plus absolute-form and alternate forms.
    // None may consume the attempt or reach exchange.
    for (const path of [
      `/other/../auth/callback?code=x&state=${state}`,
      `/auth/callback/../callback?code=x&state=${state}`,
      `/auth/./callback?code=x&state=${state}`,
      `http://127.0.0.1:${String(port)}/auth/callback?code=x&state=${state}`,
      `//auth/callback?code=x&state=${state}`,
      `/auth/callback/?code=x&state=${state}`,
    ]) {
      const response = await rawRequest({ port, method: "GET", path });
      expect(response.status).toBe(400);
      expect(response.body).not.toContain("Callback received");
    }
    expect(session.provider.tokenHits).toBe(0);
    const callback = await driveBrowser(authorizeUrl);
    expect(callback.status).toBe(200);
    await pending;
    expect(terminal(session.messages, "a1")).toMatchObject({ terminal: "completed" });
    expect(session.provider.tokenHits).toBe(1);
  });

  it("callback page stays neutral when later gates fail", async () => {
    const cases: { configure: (provider: FakeProvider) => void; code: string }[] = [
      {
        configure: (provider) => {
          provider.scope = "openid profile";
        },
        code: "auth_scope_missing",
      },
      {
        configure: (provider) => {
          provider.identityMode = "bad_nonce";
        },
        code: "auth_identity_failed",
      },
      {
        configure: (provider) => {
          provider.exchangeMode = "invalid_grant";
        },
        code: "auth_exchange_rejected",
      },
    ];
    for (const { configure, code } of cases) {
      const provider = new FakeProvider();
      configure(provider);
      const session = await makeSession({}, provider);
      const { pending, authorizeUrl } = await startAuth(session);
      const callback = await driveBrowser(authorizeUrl);
      expect(callback.status).toBe(200);
      const page = await callback.text();
      // The page is served before exchange, identity and scope gates
      // run, so it must not claim success.
      expect(page).toContain("Callback received");
      expect(page).not.toContain("Sign-in complete");
      await pending;
      expect(terminal(session.messages, "a1")).toMatchObject({ terminal: "failed", code });
      await session.host.handle({ v: 1, id: "s1", op: "status" });
      expect(terminal(session.messages, "s1")).toMatchObject({ signedIn: false });
    }
  });

  it("cancel after identity validation resolves cannot commit signed-in state", async () => {
    // Deterministic commit race: the validator schedules the cancel
    // two microtasks out, so it lands after the flow's own aborted
    // check but before the host commits the completed outcome.
    let sessionRef: Session | null = null;
    let scheduled = false;
    const session = await makeSession({
      validateIdentity: () => {
        if (!scheduled) {
          scheduled = true;
          queueMicrotask(() => {
            queueMicrotask(() => {
              void sessionRef?.host.handle({ v: 1, id: "c1", op: "auth.cancel" });
            });
          });
        }
        return Promise.resolve({ subject: SUBJECT });
      },
    });
    sessionRef = session;
    const { pending, authorizeUrl } = await startAuth(session);
    await driveBrowser(authorizeUrl);
    await pending;
    expect(terminal(session.messages, "c1")).toMatchObject({ outcome: "cancelled" });
    expect(terminal(session.messages, "a1")).toMatchObject({
      terminal: "cancelled",
      code: "auth_cancelled",
    });
    expect(session.messages.filter((m) => m.id === "a1")).toHaveLength(1);
    await session.host.handle({ v: 1, id: "s1", op: "status" });
    expect(terminal(session.messages, "s1")).toMatchObject({
      signedIn: false,
      authPending: false,
    });
  });

  it("replacement after identity validation resolves cannot commit signed-in state", async () => {
    let sessionRef: Session | null = null;
    let scheduled = false;
    const replacementRef: { pending: Promise<void> | null } = { pending: null };
    const session = await makeSession({
      validateIdentity: () => {
        if (!scheduled) {
          scheduled = true;
          queueMicrotask(() => {
            queueMicrotask(() => {
              replacementRef.pending =
                sessionRef?.host.handle({ v: 1, id: "a2", op: "auth.start" }) ?? null;
            });
          });
        }
        return Promise.resolve({ subject: SUBJECT });
      },
    });
    sessionRef = session;
    const { pending, authorizeUrl } = await startAuth(session);
    await driveBrowser(authorizeUrl);
    await pending;
    expect(terminal(session.messages, "a1")).toMatchObject({
      terminal: "cancelled",
      code: "auth_replaced",
    });
    expect(session.messages.filter((m) => m.id === "a1")).toHaveLength(1);
    const replacementUrl = await session.browser.urlAt(1);
    await session.host.handle({ v: 1, id: "s1", op: "status" });
    expect(terminal(session.messages, "s1")).toMatchObject({
      signedIn: false,
      authPending: true,
    });
    const callback = await driveBrowser(replacementUrl);
    expect(callback.status).toBe(200);
    if (replacementRef.pending === null) throw new Error("replacement attempt did not start");
    await replacementRef.pending;
    expect(terminal(session.messages, "a2")).toMatchObject({ terminal: "completed" });
    await session.host.handle({ v: 1, id: "s2", op: "status" });
    expect(terminal(session.messages, "s2")).toMatchObject({ signedIn: true });
  });
});
