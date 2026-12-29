import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  DYNAMIC_AGENT_CLIENT_ID,
  OPENAI_ISSUER,
  OPENAI_TOKEN_ENDPOINT,
  REQUIRED_DIRECT_SCOPE,
} from "../../packages/auth-siwc/src/constants";
import { validateIdTokenWithKeySet } from "../../packages/auth-siwc/src/oidc";
import type { AuthorizationTransaction } from "../../packages/auth-siwc/src/transaction";
import { signInAndRespond } from "../../packages/orchestrator/src/orchestrator";

// Synthetic acceptance for the production orchestrator: the real
// authorize, callback, exchange, scope gate, ID-token validation, model
// listing and streamed response components composed by
// signInAndRespond, against a fake fetch router and synthetic signing
// keys. No live auth, JWKS, inference, credential storage or expense.
// The router throws on any unexpected URL, so a live call cannot slip
// through, and every failure witness asserts inference was never reached.
const CLIENT = "oaiapp_issued";
const NONCE = "nonce-nonce-nonce-nonce-nonce";
const NOW = new Date("2026-12-29T12:00:00Z");
const NOW_S = Math.floor(NOW.getTime() / 1000);
const MODELS_URL = "https://api.openai.com/v1/models";
const RESPONSES_URL = "https://api.openai.com/v1/responses";

let keySet: ReturnType<typeof createLocalJWKSet>;
let signingKey: CryptoKey;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  signingKey = pair.privateKey;
  const jwk = await exportJWK(pair.publicKey);
  keySet = createLocalJWKSet({ keys: [{ ...jwk, kid: "synthetic-1", alg: "RS256" }] });
});

function transaction(): AuthorizationTransaction {
  return {
    clientId: DYNAMIC_AGENT_CLIENT_ID,
    hostId: "urn:uuid:00000000-0000-4000-8000-000000000000",
    redirectUri: "http://127.0.0.1:53147/auth/callback",
    state: "state-state-state-state-state",
    nonce: NONCE,
    verifier: "v".repeat(64),
    challenge: "c".repeat(43),
    createdAt: 1,
  };
}

async function idToken(options: { nonce?: string; expiresAtS?: number }): Promise<string> {
  return new SignJWT({
    iss: OPENAI_ISSUER,
    aud: CLIENT,
    sub: "synthetic-subject",
    nonce: options.nonce ?? NONCE,
    exp: options.expiresAtS ?? NOW_S + 600,
    iat: NOW_S - 60,
  })
    .setProtectedHeader({ alg: "RS256", kid: "synthetic-1" })
    .sign(signingKey);
}

interface FakeProviderOptions {
  scope?: string;
  nonce?: string;
  idTokenExpiresAtS?: number;
  expiresIn?: number;
  modelsStatus?: number;
  responsesStatus?: number;
  onModels?: () => void;
}

interface FakeProvider {
  fetchImpl: typeof fetch;
  calls: string[];
  inits: (RequestInit | undefined)[];
  responseBodies: Record<string, unknown>[];
}

async function fakeProvider(options: FakeProviderOptions = {}): Promise<FakeProvider> {
  const calls: string[] = [];
  const inits: (RequestInit | undefined)[] = [];
  const responseBodies: Record<string, unknown>[] = [];
  const token = await idToken({
    ...(options.nonce !== undefined ? { nonce: options.nonce } : {}),
    ...(options.idTokenExpiresAtS !== undefined ? { expiresAtS: options.idTokenExpiresAtS } : {}),
  });
  const fetchImpl = vi.fn<typeof fetch>((input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    inits.push(init);
    if (url === OPENAI_TOKEN_ENDPOINT) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            access_token: "synthetic-access-token",
            refresh_token: "synthetic-refresh-token",
            id_token: token,
            token_type: "Bearer",
            expires_in: options.expiresIn ?? 3600,
            scope: options.scope ?? `openid profile ${REQUIRED_DIRECT_SCOPE}`,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    }
    if (url === MODELS_URL || url === RESPONSES_URL) {
      const headers = init?.headers as Record<string, string> | undefined;
      if (headers?.["Authorization"] !== "Bearer synthetic-access-token") {
        return Promise.resolve(new Response(null, { status: 401 }));
      }
      if (url === MODELS_URL) {
        options.onModels?.();
        if (options.modelsStatus !== undefined) {
          return Promise.resolve(new Response(null, { status: options.modelsStatus }));
        }
        return Promise.resolve(
          new Response(JSON.stringify({ data: [{ id: "fake-model" }] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      const rawBody = typeof init?.body === "string" ? init.body : "{}";
      responseBodies.push(JSON.parse(rawBody) as Record<string, unknown>);
      if (options.responsesStatus !== undefined) {
        return Promise.resolve(new Response(null, { status: options.responsesStatus }));
      }
      return Promise.resolve(
        new Response(
          'data: {"type":"response.output_text.delta","delta":"Hei"}\n\n' +
            'data: {"type":"response.output_text.delta","delta":"!"}\n\n' +
            'data: {"type":"response.completed","response":{"id":"r1"}}\n\n',
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        ),
      );
    }
    throw new Error(`Unexpected URL in synthetic provider: ${url}`);
  });
  return { fetchImpl, calls, inits, responseBodies };
}

interface RunOptions {
  now?: () => Date;
  callbackState?: string;
  callbackUrl?: (state: string) => string;
  signal?: AbortSignal;
}

function run(provider: FakeProvider, options: RunOptions = {}) {
  const seenAuthorizationUrls: URL[] = [];
  const result = signInAndRespond(
    {
      agentName: "Glotterfly",
      transaction: transaction(),
      expectedCallbackUrl: "chrome-extension://example/oauth-callback.html",
      openAuthorization: (authorizationUrl) => {
        seenAuthorizationUrls.push(authorizationUrl);
        const state = options.callbackState ?? authorizationUrl.searchParams.get("state") ?? "";
        return Promise.resolve(
          options.callbackUrl?.(state) ??
            `chrome-extension://example/oauth-callback.html?code=synthetic-code&state=${state}&client_id=${CLIENT}`,
        );
      },
      request: { input: [{ role: "user", content: "Translate Hello" }] },
      ...(options.signal ? { signal: options.signal } : {}),
    },
    {
      fetchImpl: provider.fetchImpl,
      validateIdToken: (input) => validateIdTokenWithKeySet(input, keySet),
      now: options.now ?? (() => NOW),
    },
  );
  return { result, seenAuthorizationUrls };
}

describe("synthetic orchestrator acceptance", () => {
  it("runs authorize, callback, exchange, validation, models and stream to completion", async () => {
    const provider = await fakeProvider();
    const { result, seenAuthorizationUrls } = run(provider);

    await expect(result).resolves.toMatchObject({
      identity: { subject: "synthetic-subject" },
      issuedClientId: CLIENT,
      model: "fake-model",
      text: "Hei!",
      completedEvent: { type: "response.completed" },
    });

    const authorizationUrl = seenAuthorizationUrls[0];
    expect(authorizationUrl?.origin).toBe("https://auth.openai.com");
    expect(authorizationUrl?.pathname).toBe("/api/accounts/authorize");
    expect(authorizationUrl?.searchParams.get("response_type")).toBe("code");
    expect(authorizationUrl?.searchParams.get("client_id")).toBe(DYNAMIC_AGENT_CLIENT_ID);
    expect(authorizationUrl?.searchParams.get("nonce")).toBe(NONCE);
    expect(authorizationUrl?.searchParams.get("scope")).toContain(REQUIRED_DIRECT_SCOPE);
    expect(authorizationUrl?.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorizationUrl?.searchParams.get("agent_name_hint")).toBe("Glotterfly");

    expect(provider.calls).toEqual([OPENAI_TOKEN_ENDPOINT, MODELS_URL, RESPONSES_URL]);
    // No request in the flow may follow a redirect, and both inference
    // calls carry exactly the exchanged synthetic access token.
    expect(provider.inits.map((init) => init?.redirect)).toEqual(["error", "error", "error"]);
    for (const init of provider.inits.slice(1)) {
      const headers = init?.headers as Record<string, string> | undefined;
      expect(headers?.["Authorization"]).toBe("Bearer synthetic-access-token");
    }
    expect(provider.responseBodies).toEqual([
      {
        model: "fake-model",
        input: [{ role: "user", content: "Translate Hello" }],
        store: false,
        stream: true,
      },
    ]);
    // The result carries no token material back to the caller.
    expect(JSON.stringify(await result)).not.toContain("synthetic-access-token");
    expect(JSON.stringify(await result)).not.toContain("synthetic-refresh-token");
  });

  it("fails before any fetch when the callback state does not match", async () => {
    const provider = await fakeProvider();
    const { result } = run(provider, { callbackState: "wrong-state-wrong-state-wrong" });

    await expect(result).rejects.toThrow("OAuth state mismatch");
    expect(provider.calls).toEqual([]);
  });

  it.each([
    ["data URL", (state: string) => `data:text/plain,synthetic?code=synthetic-code&state=${state}`],
    [
      "wrong extension host",
      (state: string) =>
        `chrome-extension://other/oauth-callback.html?code=synthetic-code&state=${state}&client_id=${CLIENT}`,
    ],
    [
      "extension host with an explicit port",
      (state: string) =>
        `chrome-extension://example:123/oauth-callback.html?code=synthetic-code&state=${state}&client_id=${CLIENT}`,
    ],
    [
      "wrong extension path",
      (state: string) =>
        `chrome-extension://example/other.html?code=synthetic-code&state=${state}&client_id=${CLIENT}`,
    ],
  ])("fails before exchange on a callback from a %s", async (_label, callbackUrl) => {
    const provider = await fakeProvider();
    const { result } = run(provider, { callbackUrl });

    await expect(result).rejects.toThrow(
      "OAuth callback did not come from the expected extension page",
    );
    expect(provider.calls).toEqual([]);
  });

  it("never reaches inference when the ID-token nonce is wrong", async () => {
    const provider = await fakeProvider({ nonce: "other-nonce-other-nonce-other" });
    const { result } = run(provider);

    await expect(result).rejects.toThrow("ID token validation failed");
    expect(provider.calls).toEqual([OPENAI_TOKEN_ENDPOINT]);
  });

  it("never reaches inference when the direct scope is missing", async () => {
    const provider = await fakeProvider({ scope: "openid profile email offline_access" });
    const { result } = run(provider);

    await expect(result).rejects.toThrow(`Missing required SIWC scope: ${REQUIRED_DIRECT_SCOPE}`);
    expect(provider.calls).toEqual([OPENAI_TOKEN_ENDPOINT]);
  });

  it("never reaches inference when the ID token is expired", async () => {
    const provider = await fakeProvider({ idTokenExpiresAtS: NOW_S - 60 });
    const { result } = run(provider);

    await expect(result).rejects.toThrow("ID token validation failed");
    expect(provider.calls).toEqual([OPENAI_TOKEN_ENDPOINT]);
  });

  it("never reaches inference when the access token lifetime has run out", async () => {
    const provider = await fakeProvider({ expiresIn: 60 });
    // Clock reads in order: exchange anchor, ID-token validation, then
    // the pre-inference expiry gate two minutes later.
    const readings = [NOW, NOW, new Date(NOW.getTime() + 120_000)];
    const { result } = run(provider, { now: () => readings.shift() ?? NOW });

    await expect(result).rejects.toThrow("SIWC access token expired before inference");
    expect(provider.calls).toEqual([OPENAI_TOKEN_ENDPOINT]);
  });

  it("rechecks access token lifetime after model listing and never streams", async () => {
    const provider = await fakeProvider({ expiresIn: 1 });
    // Clock reads in order: exchange anchor, ID-token validation,
    // pre-models gate, then the pre-stream gate two seconds later.
    const readings = [NOW, NOW, NOW, new Date(NOW.getTime() + 2_000)];
    const { result } = run(provider, { now: () => readings.shift() ?? NOW });

    await expect(result).rejects.toThrow("SIWC access token expired before inference");
    expect(provider.calls).toEqual([OPENAI_TOKEN_ENDPOINT, MODELS_URL]);
  });

  it("rechecks cancellation after model listing and never streams", async () => {
    const controller = new AbortController();
    const provider = await fakeProvider({
      onModels: () => {
        controller.abort();
      },
    });
    const { result } = run(provider, { signal: controller.signal });

    await expect(result).rejects.toThrow();
    expect(provider.calls).toEqual([OPENAI_TOKEN_ENDPOINT, MODELS_URL]);
  });

  it("fails closed on a redirect from model listing and never streams", async () => {
    const provider = await fakeProvider({ modelsStatus: 302 });
    const { result } = run(provider);

    await expect(result).rejects.toThrow("OpenAI request failed with HTTP 302");
    expect(provider.calls).toEqual([OPENAI_TOKEN_ENDPOINT, MODELS_URL]);
  });

  it("fails closed on a non-2xx streamed response", async () => {
    const provider = await fakeProvider({ responsesStatus: 500 });
    const { result } = run(provider);

    await expect(result).rejects.toThrow("OpenAI request failed with HTTP 500");
    expect(provider.calls).toEqual([OPENAI_TOKEN_ENDPOINT, MODELS_URL, RESPONSES_URL]);
  });
});
