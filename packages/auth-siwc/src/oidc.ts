import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { DYNAMIC_AGENT_CLIENT_ID, OPENAI_ISSUER, OPENAI_JWKS_URI } from "./constants";

export interface OidcValidationInput {
  idToken: string;
  nonce: string;
  /** The issued client ID. Never `dynamic_agent_client`. */
  clientId: string;
  /** When set (returning identity), the verified subject must match exactly. */
  expectedSubject?: string;
  now?: Date;
}

export interface ValidatedIdentity {
  subject: string;
  email?: string;
  name?: string;
}

export type OidcValidator = (input: OidcValidationInput) => Promise<ValidatedIdentity>;

// Pinned official trust root from OpenAI discovery
// (https://auth.openai.com/.well-known/openid-configuration). The issuer and
// JWKS URI are fixed constants, never caller- or page-supplied, so no caller
// can point verification at an arbitrary JWKS URL. Discovery publishes RS256
// as the ID-token signing algorithm; it is the only algorithm accepted.
const remoteJwks = createRemoteJWKSet(new URL(OPENAI_JWKS_URI));

/**
 * Verify an ID token against a key set. The production entry point below
 * always passes the pinned remote JWKS; this seam exists so tests can use
 * synthetic local keys. It accepts no URL.
 */
export async function validateIdTokenWithKeySet(
  input: OidcValidationInput,
  keySet: JWTVerifyGetKey,
): Promise<ValidatedIdentity> {
  const { idToken, nonce, clientId, expectedSubject, now } = input;
  if (!idToken || !nonce || !clientId || clientId === DYNAMIC_AGENT_CLIENT_ID) {
    throw new Error("ID token validation failed");
  }
  let payload;
  try {
    ({ payload } = await jwtVerify(idToken, keySet, {
      algorithms: ["RS256"],
      issuer: OPENAI_ISSUER,
      audience: clientId,
      requiredClaims: ["iss", "aud", "exp", "iat", "nonce", "sub"],
      ...(now ? { currentDate: now } : {}),
    }));
  } catch {
    // Generic on purpose: jose errors can echo claim values, and the raw
    // token or provider detail must never reach logs or UI.
    throw new Error("ID token validation failed");
  }
  // Exact audience: OIDC Core allows `aud` as a scalar or an array. A
  // singleton array naming only this client is the same audience; a
  // multi-audience token is not this client's ID token, even when this
  // client is one of the audiences.
  const audienceOk =
    payload.aud === clientId ||
    (Array.isArray(payload.aud) && payload.aud.length === 1 && payload.aud[0] === clientId);
  if (!audienceOk) throw new Error("ID token validation failed");
  // OIDC Core requires a numeric issuance time.
  if (typeof payload.iat !== "number" || !Number.isFinite(payload.iat)) {
    throw new Error("ID token validation failed");
  }
  if (payload["nonce"] !== nonce) throw new Error("ID token validation failed");
  if (typeof payload.sub !== "string" || !payload.sub) {
    throw new Error("ID token validation failed");
  }
  if (expectedSubject !== undefined && payload.sub !== expectedSubject) {
    throw new Error("ID token validation failed");
  }
  const identity: ValidatedIdentity = { subject: payload.sub };
  if (payload["email"] !== undefined) {
    if (typeof payload["email"] !== "string" || !payload["email"]) {
      throw new Error("ID token validation failed");
    }
    identity.email = payload["email"];
  }
  if (payload["name"] !== undefined) {
    if (typeof payload["name"] !== "string" || !payload["name"]) {
      throw new Error("ID token validation failed");
    }
    identity.name = payload["name"];
  }
  return identity;
}

/**
 * Validate a SIWC ID token cryptographically before any credential storage
 * or inference: RS256 signature against the pinned official JWKS, exact
 * issuer, exact issued-client audience (scalar or singleton array, never
 * multi-audience), required expiry and numeric issuance time, exact nonce,
 * and a non-empty subject (matching `expectedSubject` for a returning
 * identity).
 */
export const validateIdToken: OidcValidator = (input) =>
  validateIdTokenWithKeySet(input, remoteJwks);
