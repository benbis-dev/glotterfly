import { parseAuthorizationCallback, type ParsedAuthorizationCallback } from "./callback";
import { installLoopbackIntercept, removeLoopbackIntercept, type DnrApi } from "./dnr";
import type { AuthorizationTransaction } from "./transaction";

/**
 * Owns the loopback callback intercept for one authorization attempt.
 *
 * The DNR session rule outlives service worker eviction, while this
 * in-memory owner does not. That asymmetry is deliberate and fails
 * closed: after a restart there is no live transaction here, so
 * reconcile() removes any leftover rule and the attempt is never
 * resumed. A callback is consumed exactly once, keyed by the
 * transaction state; a state mismatch does not consume the attempt,
 * so a stray or spoofed callback cannot kill a legitimate one.
 *
 * Synthetic qualification only in this slice: nothing here is wired
 * into the background entrypoint, installs a session provider, or
 * stores credentials. That wiring is a separately approved step.
 */

export interface CallbackLifecycleTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface CallbackLifecycleDeps {
  dnr: DnrApi;
  now?: () => number;
  timers?: CallbackLifecycleTimers;
  onTimeout?: () => void;
  onCleanupError?: (error: unknown) => void;
}

export interface BeginCallbackOptions {
  extensionCallbackUrl: string;
  timeoutMs: number;
}

const MAX_TIMEOUT_MS = 15 * 60 * 1000;

const defaultTimers: CallbackLifecycleTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

function validatedExtensionCallback(extensionCallbackUrl: string): URL {
  const url = new URL(extensionCallbackUrl);
  if (
    url.protocol !== "chrome-extension:" ||
    !url.hostname ||
    url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("Expected OAuth callback must be an extension page URL");
  }
  return url;
}

function loopbackPort(transaction: AuthorizationTransaction): number {
  const url = new URL(transaction.redirectUri);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    url.pathname !== "/auth/callback"
  ) {
    throw new Error("Authorization transaction redirect is not the loopback callback");
  }
  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("Authorization transaction redirect has no valid loopback port");
  }
  return port;
}

export class CallbackLifecycle {
  readonly #dnr: DnrApi;
  readonly #now: () => number;
  readonly #timers: CallbackLifecycleTimers;
  readonly #onTimeout: (() => void) | undefined;
  readonly #onCleanupError: ((error: unknown) => void) | undefined;

  #active: {
    transaction: AuthorizationTransaction;
    expiresAt: number;
    callbackUrl: URL;
  } | null = null;
  // In-flight transitions. A cleanup in flight is not idle: begin()
  // is refused until removal completes, and cancel()/reconcile()/
  // consume() serialize behind a start still installing the rule, so
  // a cancel issued during install cannot be undone by the install
  // finishing afterwards.
  #starting: Promise<void> | null = null;
  #finishing: Promise<void> | null = null;
  #timer: unknown = null;
  // Set when rule removal failed, so a leftover rule may still exist.
  // A replacement attempt is refused until reconciliation verifies
  // the orphan rule is gone.
  #orphanRule = false;

  constructor(deps: CallbackLifecycleDeps) {
    this.#dnr = deps.dnr;
    this.#now = deps.now ?? Date.now;
    this.#timers = deps.timers ?? defaultTimers;
    this.#onTimeout = deps.onTimeout;
    this.#onCleanupError = deps.onCleanupError;
  }

  get active(): boolean {
    return this.#active !== null;
  }

  /**
   * Install the intercept before any navigation to the authorization
   * URL. Install failure aborts the attempt: no transaction becomes
   * active and no timer runs.
   */
  async begin(transaction: AuthorizationTransaction, options: BeginCallbackOptions): Promise<void> {
    if (this.#active !== null || this.#starting !== null || this.#finishing !== null) {
      throw new Error("An authorization callback attempt is already active");
    }
    if (this.#orphanRule) {
      throw new Error("Callback rule cleanup is unverified; reconcile before a new attempt");
    }
    if (
      !Number.isFinite(options.timeoutMs) ||
      options.timeoutMs <= 0 ||
      options.timeoutMs > MAX_TIMEOUT_MS
    ) {
      throw new Error("Callback timeout must be positive and at most 15 minutes");
    }
    const port = loopbackPort(transaction);
    const callbackUrl = validatedExtensionCallback(options.extensionCallbackUrl);

    const start = (async () => {
      await installLoopbackIntercept(this.#dnr, port, options.extensionCallbackUrl);
      this.#active = { transaction, expiresAt: this.#now() + options.timeoutMs, callbackUrl };
      this.#timer = this.#timers.setTimeout(() => {
        void this.#expire();
      }, options.timeoutMs);
    })();
    this.#starting = start;
    try {
      await start;
    } finally {
      if (this.#starting === start) this.#starting = null;
    }
  }

  /**
   * Consume the callback for the active attempt exactly once. The
   * intercept is removed whether the provider returned a code or a
   * matching-state error such as user cancellation. A state mismatch
   * leaves the attempt active. Remove failure surfaces to the caller
   * instead of being swallowed, because a leftover rule would
   * redirect a future callback.
   */
  async consume(callbackUrl: string): Promise<ParsedAuthorizationCallback> {
    await this.#awaitTransitions();
    const active = this.#active;
    if (active === null) {
      throw new Error("No authorization callback attempt is active");
    }
    if (this.#now() >= active.expiresAt) {
      await this.#finish();
      throw new Error("Authorization callback attempt timed out");
    }

    // Admission before consumption: the callback must come from the
    // exact intended extension page and carry exactly one state
    // matching this attempt. Anything else is rejected without side
    // effects, so a wrong-origin, wrong-state or ambiguous callback
    // cannot consume or clear a legitimate attempt, even when it is
    // also malformed in some other way.
    const callback = new URL(callbackUrl);
    const expected = active.callbackUrl;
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
    const states = callback.searchParams.getAll("state");
    if (states.length !== 1 || states[0] !== active.transaction.state) {
      throw new Error("OAuth state mismatch");
    }

    let parsed: ParsedAuthorizationCallback;
    try {
      parsed = parseAuthorizationCallback(callbackUrl, active.transaction);
    } catch (error) {
      // Matching-state error (including cancellation) or malformed
      // callback for this attempt: consume it and drop the rule.
      await this.#finish();
      throw error;
    }

    await this.#finish();
    return parsed;
  }

  /** Cancel the active attempt, if any, and remove the intercept. */
  async cancel(): Promise<void> {
    if (this.#starting !== null) {
      // Serialize behind the install, then remove whatever it set up.
      await this.#starting.catch(() => undefined);
    }
    await this.#finish();
  }

  /**
   * Startup reconciliation. Keeps the intercept only when this owner
   * still holds the live transaction the caller recovered. In every
   * other case, including a fresh owner after a worker restart, the
   * rule is removed and the attempt fails closed. Returns true when
   * the intercept was kept.
   */
  async reconcile(liveTransactionState: string | null): Promise<boolean> {
    if (this.#starting !== null) {
      await this.#starting.catch(() => undefined);
    }
    if (this.#finishing !== null) {
      await this.#finishing.catch(() => undefined);
      if (this.#active === null && !this.#orphanRule) return false;
    }
    if (
      this.#active !== null &&
      liveTransactionState !== null &&
      liveTransactionState === this.#active.transaction.state &&
      this.#now() < this.#active.expiresAt
    ) {
      return true;
    }
    await this.#finish();
    return false;
  }

  async #expire(): Promise<void> {
    if (this.#active === null) return;
    try {
      await this.#finish();
    } catch (error) {
      this.#onCleanupError?.(error);
    }
    this.#onTimeout?.();
  }

  async #awaitTransitions(): Promise<void> {
    if (this.#starting !== null) {
      await this.#starting.catch(() => undefined);
    }
    if (this.#finishing !== null) {
      await this.#finishing.catch(() => undefined);
    }
  }

  async #finish(): Promise<void> {
    if (this.#finishing !== null) return this.#finishing;
    const finish = (async () => {
      if (this.#timer !== null) {
        this.#timers.clearTimeout(this.#timer);
        this.#timer = null;
      }
      this.#active = null;
      try {
        await removeLoopbackIntercept(this.#dnr);
      } catch (error) {
        this.#orphanRule = true;
        throw error;
      }
      this.#orphanRule = false;
    })();
    this.#finishing = finish;
    try {
      await finish;
    } finally {
      if (this.#finishing === finish) this.#finishing = null;
    }
  }
}
