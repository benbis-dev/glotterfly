import {
  assertDirectInferenceScope,
  buildAuthorizationUrl,
  exchangeAuthorizationCode,
  parseAuthorizationCallback,
  validateIdToken,
  type AuthorizationTransaction,
  type OidcValidator,
  type ValidatedIdentity,
} from "@glotterfly/auth-siwc";
import {
  listModels,
  streamResponse,
  type CompletedResponse,
  type StreamResponseInput,
} from "@glotterfly/openai-transport";

/**
 * Production-shaped composition of the existing SIWC and transport
 * components, in the only order that keeps inference unreachable until
 * every gate has passed:
 *
 * 1. Build the authorization URL and hand it to the caller-supplied
 *    browser step, which returns the callback URL.
 * 2. Parse and state-check the callback against the pending transaction.
 * 3. Exchange the code at the fixed token endpoint. The exchange already
 *    asserts the direct-inference scope; it is asserted again here so the
 *    gate is explicit at the composition boundary.
 * 4. Validate the ID token cryptographically (signature, issuer, exact
 *    audience, expiry, nonce, subject) before anything is used.
 * 5. Refuse an access token whose lifetime has already run out.
 * 6. Only then list models and stream one response to completion.
 *
 * This module stores nothing, returns no token material, and adds no
 * endpoint, permission or persistence of its own. It is not wired into
 * the extension entrypoints yet; the caller owns browser navigation,
 * transaction storage and any credential-storage decision.
 */
export interface OrchestratorDependencies {
  /** Injected transport. Defaults to the platform fetch. */
  fetchImpl?: typeof fetch;
  /**
   * ID-token validator. Defaults to the production validator pinned to
   * the official issuer and JWKS. Tests inject a synthetic local key set
   * through the same seam the auth package already exposes.
   */
  validateIdToken?: OidcValidator;
  /** Clock, injected so expiry behaviour is deterministic in tests. */
  now?: () => Date;
}

export interface SignInAndRespondInput {
  authorizationEndpoint: string;
  agentName: string;
  transaction: AuthorizationTransaction;
  /**
   * Browser step: open the authorization URL for the user and resolve
   * with the callback URL the provider returns to. The orchestrator
   * never navigates, logs or persists that URL.
   */
  openAuthorization: (authorizationUrl: URL) => Promise<string>;
  /** Returning identity: the verified ID-token subject must match. */
  expectedSubject?: string;
  /**
   * The streamed response to run once sign-in is proven. The model is
   * optional: when omitted, the first listed model is used; when given,
   * it must be among the listed models.
   */
  request: Omit<StreamResponseInput, "model"> & { model?: string };
  signal?: AbortSignal;
}

export interface SignInAndRespondResult {
  identity: ValidatedIdentity;
  issuedClientId: string;
  model: string;
  text: string;
  completedEvent: CompletedResponse["completedEvent"];
}

export async function signInAndRespond(
  input: SignInAndRespondInput,
  dependencies: OrchestratorDependencies = {},
): Promise<SignInAndRespondResult> {
  const { transaction, signal } = input;
  const fetchImpl = dependencies.fetchImpl ?? fetch;
  const validate = dependencies.validateIdToken ?? validateIdToken;
  const now = dependencies.now ?? (() => new Date());

  signal?.throwIfAborted();
  const authorizationUrl = buildAuthorizationUrl({
    authorizationEndpoint: input.authorizationEndpoint,
    agentName: input.agentName,
    transaction,
  });
  const callbackUrl = await input.openAuthorization(authorizationUrl);
  signal?.throwIfAborted();

  const { code, issuedClientId } = parseAuthorizationCallback(callbackUrl, transaction);

  // Conservative expiry anchor: the access-token lifetime is counted from
  // before the exchange request, never from after it returns.
  const exchangeStartedAt = now();
  const tokens = await exchangeAuthorizationCode(
    {
      code,
      issuedClientId,
      transaction,
      ...(signal ? { signal } : {}),
    },
    fetchImpl,
  );
  assertDirectInferenceScope(tokens.scope);

  const identity = await validate({
    idToken: tokens.id_token,
    nonce: transaction.nonce,
    clientId: issuedClientId,
    ...(input.expectedSubject !== undefined ? { expectedSubject: input.expectedSubject } : {}),
    now: now(),
  });

  const accessTokenExpiresAt = exchangeStartedAt.getTime() + tokens.expires_in * 1000;
  if (now().getTime() >= accessTokenExpiresAt) {
    throw new Error("SIWC access token expired before inference");
  }
  signal?.throwIfAborted();

  const models = await listModels({ accessToken: tokens.access_token, fetchImpl }, signal);
  const model = input.request.model ?? models[0];
  if (!model || !models.includes(model)) {
    throw new Error("No available model for the requested response");
  }

  const completed = await streamResponse(
    { accessToken: tokens.access_token, fetchImpl },
    {
      model,
      ...(input.request.instructions ? { instructions: input.request.instructions } : {}),
      input: input.request.input,
    },
    signal,
  );

  return {
    identity,
    issuedClientId,
    model,
    text: completed.text,
    completedEvent: completed.completedEvent,
  };
}
