import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";

// Synthetic loopback OAuth flow for the native token broker prototype,
// slice 2. This module is reachable only when a host session is
// constructed with a SyntheticAuthConfig. The shipped entrypoint
// (main.ts) passes no config, so auth.start stays unavailable there.
//
// The seam is deliberately synthetic-only: the authorization endpoint
// must be plain http on 127.0.0.1, so this code cannot be pointed at a
// real provider. A later slice that talks to a real provider replaces
// this seam instead of widening it. Nothing here persists, logs, or
// returns over IPC: state, nonce, verifier, code and tokens stay in
// this process and are discarded at the terminal outcome.

export const LOOPBACK_CALLBACK_PATH = "/auth/callback";
export const MAX_CALLBACK_URL_CHARS = 8_192;
export const DEFAULT_AUTH_TIMEOUT_MS = 120_000;
export const DEFAULT_EXCHANGE_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_BAD_ATTEMPTS = 8;
// Mirrors REQUIRED_DIRECT_SCOPE in packages/auth-siwc. Duplicated as a
// literal so the native host takes no dependency on the extension auth
// package; a test pins the two values together.
export const NATIVE_REQUIRED_DIRECT_SCOPE = "chatgpt.tokens.use.direct";
const SYNTHETIC_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "resource.invoke",
  NATIVE_REQUIRED_DIRECT_SCOPE,
] as const;

const CLIENT_ID = /^[A-Za-z0-9._~-]{1,128}$/;
const ALLOWED_CALLBACK_PARAMS = new Set([
  "code",
  "state",
  "client_id",
  "scope",
  "error",
  "error_description",
]);

export interface SyntheticExchangeInput {
  code: string;
  codeVerifier: string;
  redirectUri: string;
  clientId: string;
  signal: AbortSignal;
}

export interface SyntheticOAuthProvider {
  /** Exact client ID bound into authorize, callback and exchange. */
  clientId: string;
  /** Synthetic authorization endpoint. Must be http on 127.0.0.1. */
  authorizationEndpoint: string;
  /**
   * Exchange the code exactly once. Resolve with an untrusted value;
   * the flow validates its shape before use. Throw
   * SyntheticExchangeError with definitive=true only when the provider
   * definitively rejected the code; any other throw is treated as an
   * unknown outcome and is never retried.
   */
  exchange: (input: SyntheticExchangeInput) => Promise<unknown>;
}

export class SyntheticExchangeError extends Error {
  readonly definitive: boolean;
  constructor(definitive: boolean) {
    super("Synthetic token exchange failed.");
    this.name = "SyntheticExchangeError";
    this.definitive = definitive;
  }
}

export interface SyntheticIdentityInput {
  idToken: string;
  nonce: string;
  clientId: string;
}

/**
 * Cryptographic identity gate, injected so the host takes no JOSE
 * dependency in this slice. Implementations must verify signature,
 * issuer, exact audience, expiry and nonce with a reviewed JOSE
 * library and resolve with a bounded subject. The subject stays
 * host-side for synthetic account binding; it never reaches IPC.
 */
export type SyntheticIdentityValidator = (
  input: SyntheticIdentityInput,
) => Promise<{ subject: string }>;

export interface SyntheticAuthConfig {
  provider: SyntheticOAuthProvider;
  validateIdentity: SyntheticIdentityValidator;
  /** Open the authorize URL in the system browser. Host-side only. */
  openBrowser: (url: string) => void | Promise<void>;
  timeoutMs?: number;
  /** Bounds the exchange await and, separately, identity validation. */
  exchangeTimeoutMs?: number;
  maxBadAttempts?: number;
  /** Test-only port override for the conflict case. Default 0 (OS-assigned). */
  listenPort?: number;
}

export type SyntheticAuthOutcome =
  // Completed carries the validated subject and exact client host-side
  // only, so a synthetic account store can bind the account record.
  // Neither value ever crosses IPC; the host reports only a bounded
  // signed-in flag and generation.
  | { kind: "completed"; subject: string; clientId: string }
  | { kind: "cancelled"; code: string }
  | { kind: "failed"; code: string }
  | { kind: "failed_before_start"; code: string }
  | { kind: "outcome_unknown"; code: string };

function boundedInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error("Synthetic auth config out of bounds.");
  }
  return value;
}

function randomBase64Url(byteLength: number): string {
  return randomBytes(byteLength).toString("base64url");
}

function stateMatches(candidate: string, expected: string): boolean {
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface ValidatedTokens {
  idToken: string;
  scope: string;
}

/**
 * Strict shape check on the untrusted exchange result. Tokens are
 * bounded, the type must be bearer, and only the ID token and scope
 * are carried forward; the access token is dropped here and no token
 * is stored or returned.
 */
function validateTokenResponse(value: unknown): ValidatedTokens | null {
  if (!isRecord(value)) return null;
  const allowed = new Set(["accessToken", "idToken", "tokenType", "expiresInSeconds", "scope"]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) return null;
  }
  const { accessToken, idToken, tokenType, expiresInSeconds, scope } = value;
  if (typeof accessToken !== "string" || accessToken.length < 1 || accessToken.length > 8_192) {
    return null;
  }
  if (typeof idToken !== "string" || idToken.length < 1 || idToken.length > 8_192) return null;
  if (typeof tokenType !== "string" || tokenType.toLowerCase() !== "bearer") return null;
  if (
    typeof expiresInSeconds !== "number" ||
    !Number.isFinite(expiresInSeconds) ||
    expiresInSeconds <= 0 ||
    expiresInSeconds > 86_400
  ) {
    return null;
  }
  if (typeof scope !== "string" || scope.length < 1 || scope.length > 1_024) return null;
  return { idToken, scope };
}

type CallbackVerdict =
  | { action: "bad_attempt" }
  | { action: "consume"; outcome: SyntheticAuthOutcome }
  | { action: "exchange"; code: string };

/**
 * One synthetic authorization attempt. A fresh instance per auth.start
 * means fresh state, nonce and PKCE every time; nothing is reused
 * across attempts, including after replacement or failure.
 */
export class SyntheticOAuthFlow {
  private readonly config: SyntheticAuthConfig;
  private readonly timeoutMs: number;
  private readonly exchangeTimeoutMs: number;
  private readonly maxBadAttempts: number;
  private readonly listenPort: number;

  constructor(config: SyntheticAuthConfig) {
    this.config = config;
    this.timeoutMs = boundedInt(config.timeoutMs, DEFAULT_AUTH_TIMEOUT_MS, 1, 600_000);
    this.exchangeTimeoutMs = boundedInt(
      config.exchangeTimeoutMs,
      DEFAULT_EXCHANGE_TIMEOUT_MS,
      1,
      120_000,
    );
    this.maxBadAttempts = boundedInt(config.maxBadAttempts, DEFAULT_MAX_BAD_ATTEMPTS, 1, 32);
    this.listenPort = boundedInt(config.listenPort, 0, 0, 65_535);
  }

  /**
   * Run the attempt to exactly one terminal outcome. The signal is the
   * host's cancel channel: auth.cancel, logout, replacement, dispose
   * and host death all abort it with a fixed reason code. Aborting
   * closes the listener and, during exchange, aborts the one exchange;
   * nothing is ever retried.
   */
  async run(signal: AbortSignal): Promise<SyntheticAuthOutcome> {
    const { provider } = this.config;
    if (!CLIENT_ID.test(provider.clientId)) {
      return { kind: "failed_before_start", code: "auth_provider_invalid" };
    }
    let endpoint: URL;
    try {
      endpoint = new URL(provider.authorizationEndpoint);
    } catch {
      return { kind: "failed_before_start", code: "auth_provider_invalid" };
    }
    // Synthetic only, enforced here rather than by convention: plain
    // http on 127.0.0.1, no credentials, no query, no fragment. This
    // seam can never open a real provider sign-in page.
    if (
      endpoint.protocol !== "http:" ||
      endpoint.hostname !== "127.0.0.1" ||
      endpoint.username !== "" ||
      endpoint.password !== "" ||
      endpoint.search !== "" ||
      endpoint.hash !== ""
    ) {
      return { kind: "failed_before_start", code: "auth_provider_invalid" };
    }
    if (aborted(signal)) return { kind: "cancelled", code: abortCode(signal) };

    const state = randomBase64Url(32);
    const nonce = randomBase64Url(32);
    const verifier = randomBase64Url(48);
    const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");

    // Bind first. The exact redirect URI is constructed from the port
    // the OS actually assigned, never guessed before listening.
    const sockets = new Set<Socket>();
    let port = 0;
    let settleCallback: ((verdict: CallbackVerdict) => void) | null = null;
    let badAttempts = 0;
    let consumed = false;

    const server = createServer({ maxHeaderSize: 16_384 }, (req, res) => {
      const verdict = this.judgeCallback(req, port, state, provider.clientId);
      if (verdict.action === "bad_attempt") {
        badAttempts += 1;
        if (badAttempts >= this.maxBadAttempts && !consumed) {
          consumed = true;
          this.respond(res, 400, false);
          settleCallback?.({
            action: "consume",
            outcome: { kind: "failed", code: "auth_too_many_attempts" },
          });
          return;
        }
        // Wrong, missing or duplicate state, and every other
        // non-matching request, does not consume the valid attempt.
        this.respond(res, 400, false);
        return;
      }
      if (consumed) {
        this.respond(res, 400, false);
        return;
      }
      consumed = true;
      this.respond(res, verdict.action === "exchange" ? 200 : 400, verdict.action === "exchange");
      settleCallback?.(verdict);
    });
    server.headersTimeout = 5_000;
    server.requestTimeout = 5_000;
    server.keepAliveTimeout = 0;
    server.maxConnections = 16;
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => {
        sockets.delete(socket);
      });
    });

    const closeListener = (): void => {
      server.close();
      for (const socket of sockets) socket.destroy();
    };

    try {
      port = await new Promise<number>((resolve, reject) => {
        const onError = (error: Error): void => {
          reject(error);
        };
        server.once("error", onError);
        server.listen(this.listenPort, "127.0.0.1", () => {
          server.removeListener("error", onError);
          const address = server.address();
          if (address === null || typeof address === "string") {
            reject(new Error("Listener has no address."));
            return;
          }
          resolve(address.port);
        });
      });
    } catch {
      closeListener();
      // Includes the port-conflict case: no authorize URL was built
      // and the browser was never opened.
      return { kind: "failed_before_start", code: "auth_listener_failed" };
    }
    // A late server error must not crash the host or leak detail; the
    // attempt still ends through timeout, abort or callback.
    server.on("error", () => undefined);

    // Cancellation or replacement can land while listen is pending.
    // Recheck before building the authorize URL or opening the
    // browser: an aborted attempt closes its listener and never
    // produces the opener side effect.
    if (aborted(signal)) {
      closeListener();
      return { kind: "cancelled", code: abortCode(signal) };
    }

    const redirectUri = `http://127.0.0.1:${String(port)}${LOOPBACK_CALLBACK_PATH}`;
    const authorizeUrl = new URL(endpoint.toString());
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("client_id", provider.clientId);
    authorizeUrl.searchParams.set("redirect_uri", redirectUri);
    authorizeUrl.searchParams.set("scope", SYNTHETIC_SCOPES.join(" "));
    authorizeUrl.searchParams.set("state", state);
    authorizeUrl.searchParams.set("nonce", nonce);
    authorizeUrl.searchParams.set("code_challenge", challenge);
    authorizeUrl.searchParams.set("code_challenge_method", "S256");

    // Arm the callback verdict before opening the browser. An opener
    // may return only after navigation completes, by which time the
    // callback has already arrived; arming afterwards would consume
    // it and then wait for a second one that never comes. The
    // timeout therefore bounds browser opening plus the callback.
    let finishVerdict: (verdict: CallbackVerdict) => void = () => undefined;
    const verdictPromise = new Promise<CallbackVerdict>((resolve) => {
      let settled = false;
      const finish = (value: CallbackVerdict): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      };
      const timer = setTimeout(() => {
        finish({
          action: "consume",
          outcome: { kind: "failed", code: "auth_timeout" },
        });
      }, this.timeoutMs);
      const onAbort = (): void => {
        finish({
          action: "consume",
          outcome: { kind: "cancelled", code: abortCode(signal) },
        });
      };
      settleCallback = finish;
      finishVerdict = finish;
      if (aborted(signal)) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });

    // Opening runs alongside the verdict wait, never in front of it:
    // a hung opener still ends through timeout or abort, and an
    // opener failure settles the attempt before start.
    void (async (): Promise<void> => {
      if (aborted(signal)) return;
      try {
        await this.config.openBrowser(authorizeUrl.toString());
      } catch {
        finishVerdict({
          action: "consume",
          outcome: aborted(signal)
            ? { kind: "cancelled", code: abortCode(signal) }
            : { kind: "failed_before_start", code: "auth_open_failed" },
        });
      }
    })();

    const verdict = await verdictPromise;

    // The listener closes on completion, cancel, timeout and every
    // consuming failure, before any exchange starts. A duplicate
    // callback after this point reaches a closed port.
    closeListener();

    if (verdict.action !== "exchange") {
      return verdict.action === "consume"
        ? verdict.outcome
        : { kind: "failed", code: "auth_malformed_callback" };
    }

    return this.exchangeOnce(verdict.code, verifier, redirectUri, nonce, signal);
  }

  /**
   * Judge one loopback request. Only an exact path plus exactly one
   * matching state can consume the attempt; everything else is a
   * bounded bad attempt. A matching state with a malformed shape
   * (duplicate or unknown parameters, code plus error, missing code,
   * wrong client ID, oversize values) fails closed and consumes.
   */
  private judgeCallback(
    req: IncomingMessage,
    port: number,
    state: string,
    clientId: string,
  ): CallbackVerdict {
    const bad: CallbackVerdict = { action: "bad_attempt" };
    if (req.method !== "GET") return bad;
    if (req.headers.host !== `127.0.0.1:${String(port)}`) return bad;
    const target = req.url ?? "";
    if (target.length < 1 || target.length > MAX_CALLBACK_URL_CHARS) return bad;
    // Exact raw origin-form path, checked before any URL parsing: a
    // normalizing parser would rewrite dot-segment, alternate and
    // absolute-form targets into the callback path, and admission
    // must not depend on that rewriting. Only the exact path, alone
    // or followed by a query, can proceed; fragments never belong in
    // a request target.
    if (target !== LOOPBACK_CALLBACK_PATH && !target.startsWith(`${LOOPBACK_CALLBACK_PATH}?`)) {
      return bad;
    }
    if (target.includes("#")) return bad;
    const contentLength = req.headers["content-length"];
    if (contentLength !== undefined && contentLength !== "0") return bad;
    if (req.headers["transfer-encoding"] !== undefined) return bad;

    let url: URL;
    try {
      url = new URL(target, `http://127.0.0.1:${String(port)}`);
    } catch {
      return bad;
    }
    if (url.pathname !== LOOPBACK_CALLBACK_PATH) return bad;

    const entries = [...url.searchParams.entries()];
    const states = entries.filter(([key]) => key === "state").map(([, value]) => value);
    // Missing, wrong or duplicate state never consumes the attempt,
    // even when the rest of the request is malformed.
    if (states.length !== 1 || !stateMatches(states[0] ?? "", state)) return bad;

    const malformed: CallbackVerdict = {
      action: "consume",
      outcome: { kind: "failed", code: "auth_malformed_callback" },
    };
    const seen = new Set<string>();
    const params = new Map<string, string>();
    for (const [key, value] of entries) {
      if (!ALLOWED_CALLBACK_PARAMS.has(key) || seen.has(key)) return malformed;
      seen.add(key);
      params.set(key, value);
    }
    const code = params.get("code");
    const error = params.get("error");
    const callbackClientId = params.get("client_id");
    const scope = params.get("scope");
    const errorDescription = params.get("error_description");
    if (code !== undefined && (code.length < 1 || code.length > 512)) return malformed;
    if (error !== undefined && !/^[a-z_]{1,64}$/.test(error)) return malformed;
    if (callbackClientId !== undefined && callbackClientId !== clientId) return malformed;
    if (scope !== undefined && (scope.length < 1 || scope.length > 512)) return malformed;
    if (errorDescription !== undefined && errorDescription.length > 256) return malformed;

    if (error !== undefined) {
      if (code !== undefined) return malformed;
      // Provider error text is never reflected. access_denied is the
      // user cancelling at the provider; anything else is a generic
      // provider failure. Both fail closed and consume the attempt.
      return {
        action: "consume",
        outcome:
          error === "access_denied"
            ? { kind: "cancelled", code: "auth_denied" }
            : { kind: "failed", code: "auth_provider_error" },
      };
    }
    if (code === undefined) return malformed;
    return { action: "exchange", code };
  }

  /**
   * Fixed generic page. Echoes no code, state or provider text. The
   * received page is served before exchange, identity and scope
   * gates run, so it stays neutral and points back to the app for
   * the actual result instead of claiming success early.
   */
  private respond(res: ServerResponse, status: number, received: boolean): void {
    const body = received
      ? "<!doctype html><title>Glotterfly</title><p>Callback received. Return to Glotterfly to see the sign-in result. You can close this tab.</p>"
      : "<!doctype html><title>Glotterfly</title><p>Sign-in was not completed.</p>";
    res.writeHead(status, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'none'",
      "X-Content-Type-Options": "nosniff",
      Connection: "close",
    });
    res.end(body);
  }

  private async exchangeOnce(
    code: string,
    verifier: string,
    redirectUri: string,
    nonce: string,
    signal: AbortSignal,
  ): Promise<SyntheticAuthOutcome> {
    const { provider } = this.config;
    if (aborted(signal)) return { kind: "cancelled", code: abortCode(signal) };
    const controller = new AbortController();
    // The deadline and cancel bound the await itself, not only a
    // signal a cooperative dependency might honour: a noncooperative
    // exchange that never settles still ends the attempt exactly
    // once, and any late value is discarded.
    const exchange = await boundedAwait(
      signal,
      this.exchangeTimeoutMs,
      () =>
        provider.exchange({
          code,
          codeVerifier: verifier,
          redirectUri,
          clientId: provider.clientId,
          signal: controller.signal,
        }),
      () => {
        controller.abort();
      },
    );
    if (exchange.kind === "cancelled") return { kind: "cancelled", code: abortCode(signal) };
    if (exchange.kind === "deadline") {
      // The code may or may not have been redeemed. Report unknown
      // and never retry; a fresh sign-in needs explicit user action.
      return { kind: "outcome_unknown", code: "auth_exchange_unknown" };
    }
    if (exchange.kind === "error") {
      if (aborted(signal)) return { kind: "cancelled", code: abortCode(signal) };
      if (exchange.error instanceof SyntheticExchangeError && exchange.error.definitive) {
        return { kind: "failed", code: "auth_exchange_rejected" };
      }
      // Transport failure or any other throw is likewise unknown.
      return { kind: "outcome_unknown", code: "auth_exchange_unknown" };
    }
    if (aborted(signal)) return { kind: "cancelled", code: abortCode(signal) };

    const tokens = validateTokenResponse(exchange.value);
    if (tokens === null) return { kind: "failed", code: "auth_exchange_malformed" };
    const granted = new Set(tokens.scope.split(/\s+/u).filter(Boolean));
    if (!granted.has(NATIVE_REQUIRED_DIRECT_SCOPE)) {
      return { kind: "failed", code: "auth_scope_missing" };
    }
    // Identity validation gets the same bounded treatment: cancel
    // settles as cancelled, the deadline fails closed, and a late
    // validator result is discarded rather than committed.
    const identity = await boundedAwait(
      signal,
      this.exchangeTimeoutMs,
      () =>
        this.config.validateIdentity({
          idToken: tokens.idToken,
          nonce,
          clientId: provider.clientId,
        }),
      () => undefined,
    );
    if (identity.kind === "cancelled") return { kind: "cancelled", code: abortCode(signal) };
    if (identity.kind !== "value") return { kind: "failed", code: "auth_identity_failed" };
    const subject: unknown = identity.value.subject;
    if (typeof subject !== "string" || subject.length < 1 || subject.length > 256) {
      return { kind: "failed", code: "auth_identity_failed" };
    }
    if (aborted(signal)) return { kind: "cancelled", code: abortCode(signal) };
    // Bounded fake success only. No token is retained and no
    // inference is enabled by this slice. The validated subject is
    // returned host-side only for synthetic account binding.
    return { kind: "completed", subject, clientId: provider.clientId };
  }
}

export type BoundedOutcome<T> =
  | { kind: "value"; value: T }
  | { kind: "error"; error: unknown }
  | { kind: "cancelled" }
  | { kind: "deadline" };

/**
 * Await one injected dependency with a hard settlement bound. Cancel
 * and the deadline settle the wait even when the dependency ignores
 * its abort signal and never resolves; onInterrupt still fires so a
 * cooperative dependency can stop. Settlement is exactly once, late
 * values and late rejections are discarded (handlers stay attached,
 * so a late rejection is never unhandled), and an already-aborted
 * attempt never starts the dependency at all.
 */
export function boundedAwait<T>(
  signal: AbortSignal,
  timeoutMs: number,
  start: () => Promise<T>,
  onInterrupt: () => void,
): Promise<BoundedOutcome<T>> {
  if (aborted(signal)) {
    onInterrupt();
    return Promise.resolve({ kind: "cancelled" });
  }
  return new Promise<BoundedOutcome<T>>((resolve) => {
    let settled = false;
    const finish = (outcome: BoundedOutcome<T>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      onInterrupt();
      finish({ kind: "deadline" });
    }, timeoutMs);
    const onAbort = (): void => {
      onInterrupt();
      finish({ kind: "cancelled" });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    let started: Promise<T>;
    try {
      started = start();
    } catch (error) {
      finish({ kind: "error", error });
      return;
    }
    started.then(
      (value) => {
        finish({ kind: "value", value });
      },
      (error: unknown) => {
        finish({ kind: "error", error });
      },
    );
  });
}

const ABORT_CODES = new Set(["auth_cancelled", "auth_logout", "auth_replaced", "auth_disposed"]);

// Read through a helper: abort state changes across awaits, and the
// type checker's narrowing of the readonly property does not.
function aborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function abortCode(signal: AbortSignal): string {
  const reason: unknown = signal.reason;
  return typeof reason === "string" && ABORT_CODES.has(reason) ? reason : "auth_cancelled";
}
