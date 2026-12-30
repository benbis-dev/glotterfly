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
 * 1. Build the authorization URL on the pinned official endpoint and
 *    hand it to the caller-supplied browser step, which returns the
 *    callback URL.
 * 2. Require the callback to come from the exact expected extension
 *    page, then parse and state-check it against the transaction.
 * 3. Exchange the code at the fixed token endpoint. The exchange already
 *    asserts the direct-inference scope; it is asserted again here so the
 *    gate is explicit at the composition boundary.
 * 4. Validate the ID token cryptographically (signature, issuer, exact
 *    audience, expiry, nonce, subject) before anything is used.
 * 5. Refuse an access token whose lifetime has already run out.
 * 6. Only then list models, recheck lifetime and cancellation, and
 *    stream one response to completion.
 *
 * This module stores nothing, returns no token material, and adds no
 * endpoint, permission or persistence of its own. The privileged
 * extension background runtime is wired to it behind the runtime
 * protocol, with a null production session provider, so live sign-in
 * and inference stay unreachable. The caller still owns browser
 * navigation, transaction storage and any credential-storage
 * decision.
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

// Fixed documented SIWC authorization endpoint. Never supplied by page
// content or callers, so transaction parameters cannot be sent to an
// arbitrary sign-in site.
const OPENAI_AUTHORIZATION_ENDPOINT = "https://auth.openai.com/api/accounts/authorize";

export interface SignInAndRespondInput {
  agentName: string;
  transaction: AuthorizationTransaction;
  /**
   * Exact extension callback page the trusted browser adapter expects,
   * without query or fragment, for example
   * chrome-extension://<extension-id>/oauth-callback.html. A callback
   * from any other scheme, host or path is refused before exchange.
   */
  expectedCallbackUrl: string;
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
    authorizationEndpoint: OPENAI_AUTHORIZATION_ENDPOINT,
    agentName: input.agentName,
    transaction,
  });
  const callbackUrl = await input.openAuthorization(authorizationUrl);
  signal?.throwIfAborted();
  assertExpectedCallback(callbackUrl, input.expectedCallbackUrl);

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
  const assertAccessTokenLive = () => {
    if (now().getTime() >= accessTokenExpiresAt) {
      throw new Error("SIWC access token expired before inference");
    }
    signal?.throwIfAborted();
  };
  assertAccessTokenLive();

  const models = await listModels({ accessToken: tokens.access_token, fetchImpl }, signal);
  const model = input.request.model ?? models[0];
  if (!model || !models.includes(model)) {
    throw new Error("No available model for the requested response");
  }

  // Model listing can outlive a short access-token lifetime or the
  // caller's patience. Recheck both immediately before page text and
  // the credential are sent to /responses.
  assertAccessTokenLive();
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

function assertExpectedCallback(callbackUrl: string, expectedCallbackUrl: string): void {
  const expected = new URL(expectedCallbackUrl);
  if (
    expected.protocol !== "chrome-extension:" ||
    !expected.hostname ||
    expected.port ||
    expected.username ||
    expected.password ||
    expected.search ||
    expected.hash
  ) {
    throw new Error("Expected OAuth callback must be an extension page URL");
  }
  const callback = new URL(callbackUrl);
  if (
    callback.protocol !== expected.protocol ||
    callback.hostname !== expected.hostname ||
    callback.port ||
    callback.pathname !== expected.pathname ||
    callback.username ||
    callback.password ||
    callback.hash
  ) {
    throw new Error("OAuth callback did not come from the expected extension page");
  }
}
