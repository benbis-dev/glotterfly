import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  DYNAMIC_AGENT_CLIENT_ID,
  OPENAI_ISSUER,
  OPENAI_TOKEN_ENDPOINT,
  REQUIRED_DIRECT_SCOPE,
} from "../../packages/auth-siwc/src/constants";
import { exchangeAuthorizationCode } from "../../packages/auth-siwc/src/exchange";
import { validateIdTokenWithKeySet } from "../../packages/auth-siwc/src/oidc";
import type { AuthorizationTransaction } from "../../packages/auth-siwc/src/transaction";
import { listModels } from "../../packages/openai-transport/src/models";
import { streamResponse } from "../../packages/openai-transport/src/responses";

// Integrated synthetic first response: the real exchange, scope gate,
// ID-token validator and transport components composed in order, with a
// fake fetch router and synthetic signing keys. No live auth, JWKS,
// inference, credential storage or expense. The router throws on any
// unexpected URL, so a live call cannot slip through.
const CLIENT = "oaiapp_issued";
const NONCE = "nonce-nonce-nonce-nonce-nonce";
const NOW = new Date("2026-12-29T12:00:00Z");
const NOW_S = Math.floor(NOW.getTime() / 1000);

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

async function idToken(nonce = NONCE): Promise<string> {
  return new SignJWT({
    iss: OPENAI_ISSUER,
    aud: CLIENT,
    sub: "synthetic-subject",
    nonce,
    exp: NOW_S + 600,
    iat: NOW_S,
  })
    .setProtectedHeader({ alg: "RS256", kid: "synthetic-1" })
    .sign(signingKey);
}

interface FakeProvider {
  fetchImpl: typeof fetch;
  calls: string[];
  responseBodies: Record<string, unknown>[];
}

async function fakeProvider(
  options: { scope?: string; nonce?: string } = {},
): Promise<FakeProvider> {
  const calls: string[] = [];
  const responseBodies: Record<string, unknown>[] = [];
  const token = await idToken(options.nonce);
  const fetchImpl = vi.fn<typeof fetch>((input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    if (url === OPENAI_TOKEN_ENDPOINT) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            access_token: "synthetic-access",
            refresh_token: "synthetic-refresh",
            id_token: token,
            token_type: "Bearer",
            expires_in: 3600,
            scope: options.scope ?? `openid profile ${REQUIRED_DIRECT_SCOPE}`,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    }
    if (url === "https://api.openai.com/v1/models") {
      const headers = init?.headers as Record<string, string> | undefined;
      if (headers?.["Authorization"] !== "Bearer synthetic-access") {
        return Promise.resolve(new Response(null, { status: 401 }));
      }
      return Promise.resolve(
        new Response(JSON.stringify({ data: [{ id: "fake-model" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }
    if (url === "https://api.openai.com/v1/responses") {
      const headers = init?.headers as Record<string, string> | undefined;
      if (headers?.["Authorization"] !== "Bearer synthetic-access") {
        return Promise.resolve(new Response(null, { status: 401 }));
      }
      const rawBody = typeof init?.body === "string" ? init.body : "{}";
      responseBodies.push(JSON.parse(rawBody) as Record<string, unknown>);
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
  return { fetchImpl, calls, responseBodies };
}

// The composition under test: exchange, then cryptographic ID-token
// validation, and only then model listing and the first streamed
// response. Inference is unreachable before validation succeeds.
async function firstResponse(provider: FakeProvider): Promise<string> {
  const pending = transaction();
  const tokens = await exchangeAuthorizationCode(
    { code: "synthetic-code", issuedClientId: CLIENT, transaction: pending },
    provider.fetchImpl,
  );
  await validateIdTokenWithKeySet(
    { idToken: tokens.id_token, nonce: pending.nonce, clientId: CLIENT, now: NOW },
    keySet,
  );
  const models = await listModels({
    accessToken: tokens.access_token,
    fetchImpl: provider.fetchImpl,
  });
  const model = models[0];
  if (!model) throw new Error("No model available");
  const completed = await streamResponse(
    { accessToken: tokens.access_token, fetchImpl: provider.fetchImpl },
    { model, input: [{ role: "user", content: "Translate Hello" }] },
  );
  return completed.text;
}

describe("integrated synthetic first response", () => {
  it("exchanges, validates, lists models and streams to response.completed in order", async () => {
    const provider = await fakeProvider();

    await expect(firstResponse(provider)).resolves.toBe("Hei!");
    expect(provider.calls).toEqual([
      OPENAI_TOKEN_ENDPOINT,
      "https://api.openai.com/v1/models",
      "https://api.openai.com/v1/responses",
    ]);
    expect(provider.responseBodies).toEqual([
      {
        model: "fake-model",
        input: [{ role: "user", content: "Translate Hello" }],
        store: false,
        stream: true,
      },
    ]);
  });

  it("never reaches inference when ID-token validation fails", async () => {
    const provider = await fakeProvider({ nonce: "other-nonce-other-nonce-other" });

    await expect(firstResponse(provider)).rejects.toThrow("ID token validation failed");
    expect(provider.calls).toEqual([OPENAI_TOKEN_ENDPOINT]);
  });

  it("never reaches inference when the direct scope is missing", async () => {
    const provider = await fakeProvider({ scope: "openid profile email offline_access" });

    await expect(firstResponse(provider)).rejects.toThrow(
      `Missing required SIWC scope: ${REQUIRED_DIRECT_SCOPE}`,
    );
    expect(provider.calls).toEqual([OPENAI_TOKEN_ENDPOINT]);
  });
});
