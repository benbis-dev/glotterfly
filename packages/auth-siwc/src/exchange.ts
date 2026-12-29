import { z } from "zod";
import { DYNAMIC_AGENT_CLIENT_ID, OPENAI_RESOURCE, OPENAI_TOKEN_ENDPOINT } from "./constants";
import { assertDirectInferenceScope, tokenResponseSchema, type TokenResponse } from "./tokens";
import type { AuthorizationTransaction } from "./transaction";

export interface AuthorizationCodeExchangeInput {
  code: string;
  issuedClientId: string;
  transaction: AuthorizationTransaction;
  signal?: AbortSignal;
}

/**
 * The authorization code is dead: per the official SIWC sign-in docs an
 * `invalid_grant` response means discard that code and start a fresh
 * authorization. It is never retried automatically.
 */
export class InvalidGrantError extends Error {
  readonly terminal = true;

  constructor() {
    super("Token exchange rejected with invalid_grant; discard the code and reauthorize");
    this.name = "InvalidGrantError";
  }
}

const oauthErrorSchema = z.looseObject({ error: z.string().min(1) });

async function readOauthErrorCode(response: Response): Promise<string | undefined> {
  try {
    const parsed = oauthErrorSchema.safeParse(await response.json());
    if (!parsed.success) return undefined;
    // Only a plain OAuth error code is ever surfaced. Descriptions and
    // any other response fields stay unread so nothing sensitive from
    // the payload can reach an error message or a log.
    return /^[a-z][a-z0-9_]*$/u.test(parsed.data.error) ? parsed.data.error : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Exchange an authorization code at the fixed documented OpenAI token
 * endpoint, using the issued client ID (never `dynamic_agent_client`),
 * the exact original redirect URI and PKCE verifier from the pending
 * transaction, and the same resource as the authorization request.
 *
 * A returned token response is not authorization to use anything: the
 * caller must still validate the ID token cryptographically before
 * storing credentials or enabling inference. This component performs
 * no identity validation, storage, or inference, makes exactly one
 * request, and never logs credentials or raw response payloads.
 */
export async function exchangeAuthorizationCode(
  input: AuthorizationCodeExchangeInput,
  fetchImpl: typeof fetch = fetch,
): Promise<TokenResponse> {
  const { code, issuedClientId, transaction, signal } = input;
  if (!code) throw new Error("Token exchange requires an authorization code");
  if (!issuedClientId || issuedClientId === DYNAMIC_AGENT_CLIENT_ID) {
    throw new Error("Token exchange requires the issued client ID, not dynamic_agent_client");
  }
  if (transaction.clientId !== DYNAMIC_AGENT_CLIENT_ID && transaction.clientId !== issuedClientId) {
    throw new Error("Issued client ID does not match the pending authorization transaction");
  }

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: issuedClientId,
    code,
    code_verifier: transaction.verifier,
    redirect_uri: transaction.redirectUri,
    resource: OPENAI_RESOURCE,
  });

  let response: Response | undefined;
  try {
    response = await fetchImpl(OPENAI_TOKEN_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body,
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    // The original error is deliberately not attached as a cause: its
    // message is not needed and must not carry request detail into logs.
  }
  if (!response) throw new Error("Token exchange request failed");

  if (!response.ok) {
    const errorCode = await readOauthErrorCode(response);
    if (errorCode === "invalid_grant") throw new InvalidGrantError();
    throw new Error(
      errorCode
        ? `Token exchange failed with HTTP ${String(response.status)} (${errorCode})`
        : `Token exchange failed with HTTP ${String(response.status)}`,
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error("Token exchange returned a malformed response");
  }
  const parsed = tokenResponseSchema.safeParse(payload);
  if (!parsed.success) throw new Error("Token exchange returned a malformed response");
  if (parsed.data.token_type.toLowerCase() !== "bearer") {
    throw new Error("Token exchange returned an unsupported token type");
  }
  assertDirectInferenceScope(parsed.data.scope);
  return parsed.data;
}
