import { describe, expect, it } from "vitest";
import { REQUIRED_DIRECT_SCOPE } from "../../packages/auth-siwc/src/constants";
import {
  assertDirectInferenceScope,
  tokenResponseSchema,
} from "../../packages/auth-siwc/src/tokens";

function syntheticTokenResponse(scope: string) {
  return {
    access_token: "synthetic-access-token",
    refresh_token: "synthetic-refresh-token",
    id_token: "synthetic-id-token",
    token_type: "Bearer",
    expires_in: 3600,
    scope,
  };
}

describe("SIWC token response and direct scope gate", () => {
  it("accepts a synthetic token response carrying the required scope", () => {
    const parsed = tokenResponseSchema.parse(
      syntheticTokenResponse(`openid profile ${REQUIRED_DIRECT_SCOPE}`),
    );

    expect(() => {
      assertDirectInferenceScope(parsed.scope);
    }).not.toThrow();
  });

  it("keeps inference disabled when the required scope is missing", () => {
    const parsed = tokenResponseSchema.parse(
      syntheticTokenResponse("openid profile email offline_access resource.invoke"),
    );

    expect(() => {
      assertDirectInferenceScope(parsed.scope);
    }).toThrow(`Missing required SIWC scope: ${REQUIRED_DIRECT_SCOPE}`);
  });

  it("does not treat a near-miss scope name as the required scope", () => {
    for (const scope of [
      `openid ${REQUIRED_DIRECT_SCOPE}.extra`,
      `openid x${REQUIRED_DIRECT_SCOPE}`,
      `openid,${REQUIRED_DIRECT_SCOPE}`,
    ]) {
      expect(() => {
        assertDirectInferenceScope(scope);
      }).toThrow(`Missing required SIWC scope: ${REQUIRED_DIRECT_SCOPE}`);
    }
  });

  it("rejects a token response without a scope or a positive expiry", () => {
    const withoutScope: Record<string, unknown> = {
      ...syntheticTokenResponse(REQUIRED_DIRECT_SCOPE),
    };
    delete withoutScope.scope;
    expect(tokenResponseSchema.safeParse(withoutScope).success).toBe(false);
    expect(
      tokenResponseSchema.safeParse({
        ...syntheticTokenResponse(REQUIRED_DIRECT_SCOPE),
        expires_in: 0,
      }).success,
    ).toBe(false);
  });
});
