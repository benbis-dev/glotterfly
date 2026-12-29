import { describe, expect, it } from "vitest";
import { parseAuthorizationCallback } from "../../packages/auth-siwc/src/callback";
import { DYNAMIC_AGENT_CLIENT_ID } from "../../packages/auth-siwc/src/constants";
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

describe("SIWC callback validation", () => {
  it("requires state to match before returning a code", () => {
    expect(() =>
      parseAuthorizationCallback(
        "chrome-extension://example/oauth-callback.html?code=abc&state=wrong&client_id=issued",
        transaction(),
      ),
    ).toThrow("OAuth state mismatch");
  });

  it("accepts a new issued client id on first registration", () => {
    expect(
      parseAuthorizationCallback(
        "chrome-extension://example/oauth-callback.html?code=abc&state=state-state-state-state-state&client_id=issued-123",
        transaction(),
      ),
    ).toEqual({ code: "abc", issuedClientId: "issued-123" });
  });

  it("accepts the scope parameter the provider may add on registration", () => {
    // Official SIWC sign-in docs: a successful new registration returns
    // code, state and the issued client_id, and may also include scope.
    // Granted scopes are taken from the token response, never from here.
    expect(
      parseAuthorizationCallback(
        "chrome-extension://example/oauth-callback.html?code=abc&scope=chatgpt.tokens.use.direct+email+offline_access+openid+profile+resource.invoke&state=state-state-state-state-state&client_id=issued-123",
        transaction(),
      ),
    ).toEqual({ code: "abc", issuedClientId: "issued-123" });
  });

  it("rejects a missing state", () => {
    expect(() =>
      parseAuthorizationCallback(
        "chrome-extension://example/oauth-callback.html?code=abc&client_id=issued-123",
        transaction(),
      ),
    ).toThrow("OAuth state mismatch");
  });

  it("validates state before handling an error callback", () => {
    // Cancellation is a clean error only for this attempt: an error
    // callback with a wrong or missing state is a state mismatch, so
    // attacker-chosen error text is never trusted first.
    expect(() =>
      parseAuthorizationCallback(
        "chrome-extension://example/oauth-callback.html?error=access_denied&state=state-state-state-state-state",
        transaction(),
      ),
    ).toThrow("access_denied");
    expect(() =>
      parseAuthorizationCallback(
        "chrome-extension://example/oauth-callback.html?error=access_denied&error_description=spoofed&state=wrong",
        transaction(),
      ),
    ).toThrow("OAuth state mismatch");
    expect(() =>
      parseAuthorizationCallback(
        "chrome-extension://example/oauth-callback.html?error=access_denied",
        transaction(),
      ),
    ).toThrow("OAuth state mismatch");
  });

  it("rejects duplicate callback parameters instead of collapsing them", () => {
    expect(() =>
      parseAuthorizationCallback(
        "chrome-extension://example/oauth-callback.html?code=abc&state=wrong&state=state-state-state-state-state&client_id=issued-123",
        transaction(),
      ),
    ).toThrow("OAuth callback has duplicate parameters");
    expect(() =>
      parseAuthorizationCallback(
        "chrome-extension://example/oauth-callback.html?code=abc&code=def&state=state-state-state-state-state&client_id=issued-123",
        transaction(),
      ),
    ).toThrow("OAuth callback has duplicate parameters");
  });

  it("rejects first registration without an issued client id", () => {
    expect(() =>
      parseAuthorizationCallback(
        "chrome-extension://example/oauth-callback.html?code=abc&state=state-state-state-state-state",
        transaction(),
      ),
    ).toThrow("First SIWC registration did not return an issued client_id");
    expect(() =>
      parseAuthorizationCallback(
        "chrome-extension://example/oauth-callback.html?code=abc&state=state-state-state-state-state&client_id=dynamic_agent_client",
        transaction(),
      ),
    ).toThrow("First SIWC registration did not return an issued client_id");
  });

  it("keeps the issued client id when reauthorization omits it", () => {
    expect(
      parseAuthorizationCallback(
        "chrome-extension://example/oauth-callback.html?code=abc&state=state-state-state-state-state",
        transaction("issued-123"),
      ),
    ).toEqual({ code: "abc", issuedClientId: "issued-123" });
  });

  it("rejects a changed returning client id", () => {
    expect(() =>
      parseAuthorizationCallback(
        "chrome-extension://example/oauth-callback.html?code=abc&state=state-state-state-state-state&client_id=other",
        transaction("issued-123"),
      ),
    ).toThrow("Returning SIWC client_id changed unexpectedly");
  });
});
