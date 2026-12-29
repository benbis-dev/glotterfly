import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import { DYNAMIC_AGENT_CLIENT_ID, OPENAI_ISSUER } from "../../packages/auth-siwc/src/constants";
import { validateIdTokenWithKeySet } from "../../packages/auth-siwc/src/oidc";

const CLIENT = "oaiapp_issued";
const NONCE = "nonce-nonce-nonce-nonce-nonce";
const NOW = new Date("2026-12-29T12:00:00Z");
const NOW_S = Math.floor(NOW.getTime() / 1000);

let keySet: ReturnType<typeof createLocalJWKSet>;
let signingKey: CryptoKey;
let otherKey: CryptoKey;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  signingKey = pair.privateKey;
  otherKey = (await generateKeyPair("RS256")).privateKey;
  const jwk = await exportJWK(pair.publicKey);
  keySet = createLocalJWKSet({ keys: [{ ...jwk, kid: "synthetic-1", alg: "RS256" }] });
});

function token(
  claims: Record<string, unknown> = {},
  options: { key?: CryptoKey; omit?: string[] } = {},
): Promise<string> {
  const payload: Record<string, unknown> = {
    iss: OPENAI_ISSUER,
    aud: CLIENT,
    sub: "synthetic-subject",
    nonce: NONCE,
    exp: NOW_S + 600,
    iat: NOW_S,
    email: "synthetic@example.invalid",
    name: "Synthetic",
    ...claims,
  };
  for (const key of options.omit ?? []) payload[key] = undefined;
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "RS256", kid: "synthetic-1" })
    .sign(options.key ?? signingKey);
}

function validate(idToken: string, extra: Record<string, unknown> = {}) {
  return validateIdTokenWithKeySet(
    { idToken, nonce: NONCE, clientId: CLIENT, now: NOW, ...extra },
    keySet,
  );
}

describe("SIWC ID-token validation (synthetic keys only)", () => {
  it("accepts a valid token and a matching returning subject", async () => {
    await expect(
      validate(await token(), { expectedSubject: "synthetic-subject" }),
    ).resolves.toEqual({
      subject: "synthetic-subject",
      email: "synthetic@example.invalid",
      name: "Synthetic",
    });
  });

  it("accepts a singleton audience array naming only this client", async () => {
    await expect(validate(await token({ aud: [CLIENT] }))).resolves.toMatchObject({
      subject: "synthetic-subject",
    });
  });

  it.each([
    ["wrong signature", () => token({}, { key: otherKey })],
    ["wrong issuer", () => token({ iss: "https://example.invalid" })],
    ["wrong audience", () => token({ aud: "oaiapp_other" })],
    ["multi audience", () => token({ aud: [CLIENT, "oaiapp_other"] })],
    ["expired", () => token({ exp: NOW_S - 1 })],
    ["missing expiry", () => token({}, { omit: ["exp"] })],
    ["missing issuance time", () => token({}, { omit: ["iat"] })],
    ["malformed issuance time", () => token({ iat: "not-a-number" })],
    ["wrong nonce", () => token({ nonce: "other-nonce-other-nonce-other" })],
    ["missing nonce", () => token({}, { omit: ["nonce"] })],
    ["missing subject", () => token({}, { omit: ["sub"] })],
    ["empty subject", () => token({ sub: "" })],
  ])("rejects %s with a generic error", async (_label, make) => {
    const idToken = await make();
    const error = await validate(idToken).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("ID token validation failed");
    expect((error as Error).message).not.toContain(idToken);
    expect((error as Error).cause).toBeUndefined();
  });

  it("rejects a mismatched returning subject and dynamic_agent_client", async () => {
    await expect(validate(await token(), { expectedSubject: "someone-else" })).rejects.toThrow(
      "ID token validation failed",
    );
    await expect(
      validateIdTokenWithKeySet(
        { idToken: await token(), nonce: NONCE, clientId: DYNAMIC_AGENT_CLIENT_ID, now: NOW },
        keySet,
      ),
    ).rejects.toThrow("ID token validation failed");
  });
});
