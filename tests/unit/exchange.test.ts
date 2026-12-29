import { describe, expect, it, vi } from "vitest";
import {
  DYNAMIC_AGENT_CLIENT_ID,
  OPENAI_RESOURCE,
  OPENAI_TOKEN_ENDPOINT,
  REQUIRED_DIRECT_SCOPE,
} from "../../packages/auth-siwc/src/constants";
import {
  exchangeAuthorizationCode,
  InvalidGrantError,
} from "../../packages/auth-siwc/src/exchange";
import type { AuthorizationTransaction } from "../../packages/auth-siwc/src/transaction";

function transaction(clientId = DYNAMIC_AGENT_CLIENT_ID): AuthorizationTransaction {
  return {
    clientId,
    hostId: "urn:uuid:00000000-0000-4000-8000-000000000000",
    redirectUri: "http://127.0.0.1:53147/auth/callback",
    state: "state-state-state-state-state",
    nonce: "nonce-nonce-nonce-nonce-nonce",
    verifier: "v".repeat(64),
    challenge: "c".repeat(43),
    createdAt: 1,
  };
}

function tokenResponse(scope = `openid profile ${REQUIRED_DIRECT_SCOPE}`) {
  return {
    access_token: "synthetic-access",
    refresh_token: "synthetic-refresh",
    id_token: "synthetic-id",
    token_type: "Bearer",
    expires_in: 3600,
    scope,
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("SIWC authorization code exchange", () => {
  it("posts the exact form-encoded grant to the fixed documented endpoint once", async () => {
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(jsonResponse(tokenResponse())));

    const result = await exchangeAuthorizationCode(
      { code: "synthetic-code", issuedClientId: "oaiapp_issued", transaction: transaction() },
      fetchImpl,
    );

    expect(result.scope).toContain(REQUIRED_DIRECT_SCOPE);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe(OPENAI_TOKEN_ENDPOINT);
    expect(init?.method).toBe("POST");
    expect(init?.headers).toEqual({
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    });
    const body = init?.body as URLSearchParams;
    expect(Object.fromEntries(body.entries())).toEqual({
      grant_type: "authorization_code",
      client_id: "oaiapp_issued",
      code: "synthetic-code",
      code_verifier: "v".repeat(64),
      redirect_uri: "http://127.0.0.1:53147/auth/callback",
      resource: OPENAI_RESOURCE,
    });
  });

  it("rejects dynamic_agent_client and a mismatched returning client before any request", async () => {
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(jsonResponse(tokenResponse())));

    await expect(
      exchangeAuthorizationCode(
        {
          code: "synthetic-code",
          issuedClientId: DYNAMIC_AGENT_CLIENT_ID,
          transaction: transaction(),
        },
        fetchImpl,
      ),
    ).rejects.toThrow("not dynamic_agent_client");
    await expect(
      exchangeAuthorizationCode(
        {
          code: "synthetic-code",
          issuedClientId: "oaiapp_other",
          transaction: transaction("oaiapp_issued"),
        },
        fetchImpl,
      ),
    ).rejects.toThrow("does not match the pending authorization transaction");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("keeps the direct-scope gate on the token response", async () => {
    const fetchImpl = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        jsonResponse(tokenResponse("openid profile email offline_access resource.invoke")),
      ),
    );

    await expect(
      exchangeAuthorizationCode(
        { code: "synthetic-code", issuedClientId: "oaiapp_issued", transaction: transaction() },
        fetchImpl,
      ),
    ).rejects.toThrow(`Missing required SIWC scope: ${REQUIRED_DIRECT_SCOPE}`);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("treats invalid_grant as terminal and surfaces no payload detail", async () => {
    const fetchImpl = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        jsonResponse(
          { error: "invalid_grant", error_description: "synthetic-sensitive-detail" },
          400,
        ),
      ),
    );

    const failure = await exchangeAuthorizationCode(
      { code: "synthetic-code", issuedClientId: "oaiapp_issued", transaction: transaction() },
      fetchImpl,
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(InvalidGrantError);
    expect((failure as InvalidGrantError).terminal).toBe(true);
    expect((failure as Error).message).not.toContain("synthetic-sensitive-detail");
    expect((failure as Error).message).not.toContain("synthetic-code");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("sanitizes other HTTP errors and malformed success payloads", async () => {
    const httpFailure = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        jsonResponse(
          { error: "server_error", error_description: "synthetic-sensitive-detail" },
          500,
        ),
      ),
    );
    await expect(
      exchangeAuthorizationCode(
        { code: "synthetic-code", issuedClientId: "oaiapp_issued", transaction: transaction() },
        httpFailure,
      ),
    ).rejects.toThrow("Token exchange failed with HTTP 500 (server_error)");

    const malformed = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response("synthetic-sensitive-detail", {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    const failure = await exchangeAuthorizationCode(
      { code: "synthetic-code", issuedClientId: "oaiapp_issued", transaction: transaction() },
      malformed,
    ).catch((error: unknown) => error);
    expect((failure as Error).message).toBe("Token exchange returned a malformed response");

    const wrongShape = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        jsonResponse({ ...tokenResponse(), expires_in: "synthetic-sensitive-detail" }),
      ),
    );
    await expect(
      exchangeAuthorizationCode(
        { code: "synthetic-code", issuedClientId: "oaiapp_issued", transaction: transaction() },
        wrongShape,
      ),
    ).rejects.toThrow("Token exchange returned a malformed response");
  });

  it("rejects a non-Bearer token type", async () => {
    const fetchImpl = vi.fn<typeof fetch>(() =>
      Promise.resolve(jsonResponse({ ...tokenResponse(), token_type: "synthetic-other" })),
    );

    await expect(
      exchangeAuthorizationCode(
        { code: "synthetic-code", issuedClientId: "oaiapp_issued", transaction: transaction() },
        fetchImpl,
      ),
    ).rejects.toThrow("unsupported token type");
  });

  it("makes one attempt on network failure and passes the abort signal through", async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn<typeof fetch>(() =>
      Promise.reject(new Error("synthetic network detail")),
    );

    await expect(
      exchangeAuthorizationCode(
        {
          code: "synthetic-code",
          issuedClientId: "oaiapp_issued",
          transaction: transaction(),
          signal: controller.signal,
        },
        fetchImpl,
      ),
    ).rejects.toThrow("Token exchange request failed");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [, init] = fetchImpl.mock.calls[0] ?? [];
    expect(init?.signal).toBe(controller.signal);
  });
});
