import { describe, expect, it } from "vitest";
import { buildAuthorizationUrl } from "../../packages/auth-siwc/src/authorize";
import { DYNAMIC_AGENT_CLIENT_ID } from "../../packages/auth-siwc/src/constants";
import type { AuthorizationTransaction } from "../../packages/auth-siwc/src/transaction";

function transaction(clientId: string): AuthorizationTransaction {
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

function authorizationUrl(
  clientId: string,
  authorizationEndpoint = "https://auth.example.test/api/accounts/authorize",
): URL {
  return buildAuthorizationUrl({
    authorizationEndpoint,
    agentName: "Glotterfly",
    transaction: transaction(clientId),
  });
}

describe("SIWC authorization URL", () => {
  it("includes agent_name_hint on initial dynamic registration", () => {
    const url = authorizationUrl(DYNAMIC_AGENT_CLIENT_ID);

    expect(url.searchParams.get("client_id")).toBe(DYNAMIC_AGENT_CLIENT_ID);
    expect(url.searchParams.get("agent_name_hint")).toBe("Glotterfly");
    expect(url.searchParams.get("ext_agent_host_id")).toBe(
      "urn:uuid:00000000-0000-4000-8000-000000000000",
    );
  });

  it("omits agent_name_hint when reauthorizing with an issued client id", () => {
    const url = authorizationUrl("issued-123");

    expect(url.searchParams.get("client_id")).toBe("issued-123");
    expect(url.searchParams.has("agent_name_hint")).toBe(false);
    expect(url.searchParams.get("ext_agent_host_id")).toBe(
      "urn:uuid:00000000-0000-4000-8000-000000000000",
    );
    expect(url.searchParams.get("state")).toBe("state-state-state-state-state");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  });

  it("deletes a stale endpoint agent_name_hint for an issued client id", () => {
    const url = authorizationUrl(
      "issued-123",
      "https://auth.example.test/api/accounts/authorize?agent_name_hint=stale&provider_param=keep",
    );

    expect(url.searchParams.has("agent_name_hint")).toBe(false);
    expect(url.searchParams.get("provider_param")).toBe("keep");
    expect(url.searchParams.get("client_id")).toBe("issued-123");
  });
});
