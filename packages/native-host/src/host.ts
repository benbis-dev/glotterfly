import { SyntheticOAuthFlow, abortCode, type SyntheticAuthConfig } from "./oauth.ts";
import {
  SyntheticAccountStoreError,
  type SyntheticAccountStore,
  type SyntheticRefreshSimulation,
  type SyntheticValidatedIdentity,
} from "./synthetic-account-store.ts";
import {
  HOST_VERSION,
  PROTOCOL_VERSION,
  ProtocolError,
  extractRequestId,
  parseHostRequest,
  type HostMessage,
  type Segment,
  type TerminalState,
} from "./protocol.ts";

export interface HostOptions {
  /** Artificial per-segment delay so cancellation is witnessable. Fake only. */
  segmentDelayMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /**
   * Called once when the session fails closed (duplicate request id,
   * unidentifiable request, or an emit failure such as a full output
   * queue). The entrypoint exits so the peer sees a disconnect and
   * reports outcome_unknown for anything in flight.
   */
  onFatal?: () => void;
  /**
   * Synthetic auth seam, slice 2. Only tests construct a session with
   * this set; the shipped entrypoint passes nothing, so auth.start and
   * auth.cancel stay unavailable there. No IPC field can supply or
   * alter it, and no auth URL, state, code, verifier or token ever
   * crosses IPC in either direction.
   */
  syntheticAuth?: SyntheticAuthConfig;
  syntheticAccount?: SyntheticAccountConfig;
}

export interface SyntheticAccountConfig {
  store: SyntheticAccountStore;
  /** Already validated fixture, ignored whenever synthetic OAuth is configured. */
  identity?: SyntheticValidatedIdentity;
  refreshSimulation: SyntheticRefreshSimulation;
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Whole-session request bound. Replay protection is never evicted:
 * ids are remembered for the life of the session, and once this many
 * distinct ids have been seen, the session fails closed instead of
 * pushing an old id out of memory. A port
 * that needs more work reconnects and starts a fresh session.
 */
export const MAX_SESSION_REQUESTS = 128;

/**
 * One host session, meaning one connectNative port. Chrome starts one
 * host process per port, so disconnect is the normal case: dispose()
 * cancels in-flight work and nothing is ever resent automatically.
 * Reconnect is for hello and status only; retrying translation or
 * sign-in needs explicit user action in a later slice.
 *
 * Only tests and the unregistered synthetic entrypoint supply a
 * disposable account store. No credentials or live provider.
 */
export class NativeHostSession {
  private readonly emitMessage: (message: HostMessage) => void;
  private readonly segmentDelayMs: number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly onFatal: (() => void) | undefined;
  private readonly syntheticAuth: SyntheticAuthConfig | undefined;
  private readonly syntheticAccount: SyntheticAccountConfig | undefined;
  private greeted = false;
  private disposed = false;
  private generation = 0;
  private signedIn = false;
  private readonly seenIds = new Set<string>();
  private readonly completedIds = new Set<string>();
  private inFlight: { id: string; controller: AbortController } | null = null;
  private authInFlight: {
    refresh: boolean;
    controller: AbortController;
    settled: Promise<void>;
  } | null = null;
  private logoutInFlight = false;

  constructor(emit: (message: HostMessage) => void, options: HostOptions = {}) {
    this.emitMessage = emit;
    this.segmentDelayMs = options.segmentDelayMs ?? 25;
    this.sleep = options.sleep ?? defaultSleep;
    this.onFatal = options.onFatal;
    this.syntheticAuth = options.syntheticAuth;
    this.syntheticAccount = options.syntheticAccount;
  }

  /** True once the session has failed closed or been disposed. */
  get closed(): boolean {
    return this.disposed;
  }

  /**
   * Fail closed: cancel in-flight work, emit nothing further, and let
   * the entrypoint drop the connection. The peer reports
   * outcome_unknown for anything in flight, which stays truthful.
   */
  private fatal(): void {
    if (this.disposed) return;
    this.dispose();
    this.onFatal?.();
  }

  private emit(message: HostMessage): void {
    try {
      this.emitMessage(message);
    } catch (error) {
      // Encoding or queue failure at the wire boundary. Fail closed
      // before rethrowing so no later request is handled on a session
      // whose output is broken.
      this.fatal();
      throw error;
    }
  }

  private fail(
    id: string,
    code: string,
    message: string,
    terminal: Exclude<TerminalState, "completed"> = "failed_before_start",
  ): void {
    this.completedIds.add(id);
    this.emit({ v: 1, id, event: "error", terminal, code, message });
  }

  private complete(id: string, fields: Record<string, unknown>): void {
    this.completedIds.add(id);
    this.emit({ v: 1, id, event: "result", terminal: "completed", ...fields });
  }

  /**
   * Handle one parsed JSON value from the wire. Throws only when
   * emitting fails, after failing the session closed; the entrypoint
   * treats that as fatal and drops the connection.
   */
  async handle(input: unknown): Promise<void> {
    if (this.disposed) return;
    // Identity first, before parsing: a malformed replay of a seen id
    // is still a duplicate, and a request with no usable id cannot be
    // given a terminal state without inventing one. Both fail closed
    // with no terminal emitted, so an id never carries two terminals
    // and a waiter can never discard the real outcome.
    const id = extractRequestId(input);
    if (id === "unknown" || this.seenIds.has(id)) {
      this.fatal();
      return;
    }
    if (this.seenIds.size >= MAX_SESSION_REQUESTS) {
      // Past the whole-session bound. Fail closed rather than evict
      // replay protection or remember unbounded new ids; the peer
      // reconnects for a fresh session.
      this.fatal();
      return;
    }
    this.seenIds.add(id);
    let request;
    try {
      request = parseHostRequest(input);
    } catch (error) {
      if (error instanceof ProtocolError) {
        this.fail(id, error.code, error.message);
      } else {
        this.fail(id, "invalid_request", "Request could not be parsed.");
      }
      return;
    }

    if (request.op === "hello") {
      if (request.protocol !== PROTOCOL_VERSION) {
        this.fail(request.id, "version_mismatch", "Host protocol version does not match.");
        return;
      }
      this.greeted = true;
      const capabilities = this.syntheticAccount ? [] : ["fake-translate"];
      if (this.syntheticAuth !== undefined) capabilities.push("synthetic-auth");
      if (this.syntheticAccount !== undefined) capabilities.push("synthetic-account-store");
      this.complete(request.id, {
        protocol: PROTOCOL_VERSION,
        hostVersion: HOST_VERSION,
        capabilities,
        ...this.accountFields(),
      });
      return;
    }
    if (!this.greeted) {
      this.fail(request.id, "hello_required", "Send hello before any other operation.");
      return;
    }

    // Fake translation tracks only the port's generation, not durable account switches.
    if (
      this.syntheticAccount &&
      (request.op === "translate" || request.op === "translate.cancel")
    ) {
      this.fail(id, "translate_unavailable", "Translation is unavailable on the account fixture.");
      return;
    }
    switch (request.op) {
      case "status":
        this.complete(request.id, {
          ...this.accountFields(),
          authPending: this.authInFlight !== null,
        });
        return;
      case "auth.start":
      case "auth.refresh":
        await this.authenticate(request.id, request.op === "auth.refresh");
        return;
      case "auth.cancel":
        if (this.syntheticAuth === undefined && this.syntheticAccount === undefined) {
          this.fail(request.id, "auth_unavailable", "Sign-in is not available in this prototype.");
        } else if (this.authInFlight !== null) {
          this.authInFlight.controller.abort("auth_cancelled");
          this.complete(request.id, { outcome: "cancelled" });
        } else {
          this.complete(request.id, { outcome: "no_pending_auth" });
        }
        return;
      case "logout":
        await this.logout(request.id);
        return;
      case "translate.cancel": {
        if (this.inFlight?.id === request.targetId) {
          this.inFlight.controller.abort();
          this.complete(request.id, { targetId: request.targetId, outcome: "cancelled" });
        } else if (this.completedIds.has(request.targetId)) {
          this.complete(request.id, { targetId: request.targetId, outcome: "already_completed" });
        } else {
          this.complete(request.id, { targetId: request.targetId, outcome: "unknown" });
        }
        return;
      }
      case "translate":
        await this.translate(request.id, request.targetLanguage, request.segments);
        return;
    }
  }

  private accountFields(): Record<string, unknown> {
    if (!this.syntheticAccount) return { signedIn: this.signedIn, generation: this.generation };
    const { signedIn, generation, state, requiresRelogin } = this.syntheticAccount.store.status();
    return { signedIn, generation, accountState: state, requiresRelogin };
  }

  private async authenticate(id: string, refresh: boolean): Promise<void> {
    const account = this.syntheticAccount;
    if (refresh ? !account : !this.syntheticAuth && !account?.identity) {
      this.fail(id, "auth_unavailable", "Sign-in is not available in this prototype.");
      return;
    }
    if (this.logoutInFlight || (this.authInFlight && (refresh || this.authInFlight.refresh))) {
      this.fail(id, "busy", "Another account operation is in flight.");
      return;
    }
    this.authInFlight?.controller.abort("auth_replaced");
    const controller = new AbortController();
    const { signal } = controller;
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const attempt = { refresh, controller, settled, started: false };
    this.authInFlight = attempt;
    try {
      if (refresh && account) {
        await this.refresh(id, account, signal);
      } else {
        this.signedIn = false;
        await this.startAuth(id, signal, attempt);
      }
    } catch (error) {
      if (this.disposed) return;
      const message = "Account operation was not completed.";
      const terminal = attempt.started ? "failed" : "failed_before_start";
      if (!(error instanceof SyntheticAccountStoreError) || error.code === "store_write_unknown") {
        this.fail(id, "auth_commit_unknown", message, "outcome_unknown");
      } else if (error.code === "cancelled") {
        this.fail(id, abortCode(signal), message, "cancelled");
      } else if (error.code === "stale_generation" || error.code === "stale_revision") {
        this.fail(id, "auth_commit_stale", message, terminal);
      } else if (error.code === "requires_relogin") {
        this.fail(id, error.code, "Sign out before signing in again.", terminal);
      } else if (error.code === "store_write_failed") {
        this.fail(id, "auth_commit_failed", message, terminal);
      } else if (error.code === "client_binding_mismatch" || error.code === "store_malformed") {
        this.fail(id, "store_unavailable", message, terminal);
      } else {
        this.fail(id, error.code, message, terminal);
      }
    } finally {
      if (this.authInFlight === attempt) this.authInFlight = null;
      settle();
    }
  }

  private async startAuth(
    id: string,
    signal: AbortSignal,
    attempt: { started: boolean },
  ): Promise<void> {
    const account = this.syntheticAccount;
    let generation = this.generation;
    // Both IPC paths must respect a durability fence, even with a fixture identity.
    const ticket = account ? await account.store.beginSignIn({ signal }) : undefined;
    let identity = account?.identity;
    if (this.syntheticAuth) {
      let outcome;
      try {
        outcome = await new SyntheticOAuthFlow(this.syntheticAuth).run(signal);
      } catch {
        outcome = { kind: "outcome_unknown", code: "auth_exchange_unknown" } as const;
      }
      if (this.disposed) return;
      if (outcome.kind !== "completed") {
        this.fail(id, outcome.code, "Sign-in was not completed.", outcome.kind);
        return;
      }
      if (signal.aborted) {
        this.fail(id, abortCode(signal), "Sign-in was not completed.", "cancelled");
        return;
      }
      attempt.started = true;
      identity = { clientId: outcome.clientId, subject: outcome.subject };
    }
    if (account && ticket && identity) {
      const result = await account.store.commitSignIn(identity, ticket, { signal });
      generation = result.generation;
    }
    if (this.closed) return;
    if (signal.aborted) {
      // A blind rollback could clear a newer session in another process.
      this.fail(id, "auth_commit_unknown", "Sign-in could not be confirmed.", "outcome_unknown");
      return;
    }
    this.signedIn = true;
    this.complete(id, {
      signedIn: true,
      generation,
      ...(account ? { accountState: "signed_in", requiresRelogin: false } : {}),
    });
  }

  private async refresh(
    id: string,
    account: SyntheticAccountConfig,
    signal: AbortSignal,
  ): Promise<void> {
    const { state, authority, requiresRelogin } = await account.store.refreshStatus(signal);
    if (signal.aborted) throw new SyntheticAccountStoreError("cancelled");
    if (state === "unavailable") {
      this.fail(id, "store_unavailable", "Account state is unavailable.");
      return;
    }
    if (!authority) {
      if (requiresRelogin) {
        this.fail(id, "requires_relogin", "Sign out before signing in again.");
      } else {
        this.fail(id, "not_signed_in", "Sign in first.");
      }
      return;
    }
    const result = await account.store.refresh(authority, account.refreshSimulation, { signal });
    if (this.disposed) return;
    if (result.outcome === "cancelled") {
      this.fail(id, abortCode(signal), "Rotation uncertain. Sign in again.", "outcome_unknown");
    } else if (result.outcome === "outcome_unknown") {
      this.fail(id, "refresh_outcome_unknown", "Sign out and sign in again.", "outcome_unknown");
    } else {
      const signedIn = result.outcome === "refreshed";
      this.complete(id, {
        signedIn,
        generation: result.generation,
        outcome: result.outcome,
        accountState: signedIn ? "signed_in" : "signed_out",
        requiresRelogin: false,
      });
    }
  }

  private async logout(id: string): Promise<void> {
    if (this.logoutInFlight) {
      this.fail(id, "busy", "Sign-out is already in flight.");
      return;
    }
    this.generation += 1;
    this.signedIn = false;
    this.inFlight?.controller.abort();
    const pending = this.authInFlight;
    pending?.controller.abort("auth_logout");
    if (!this.syntheticAccount) {
      this.complete(id, { signedIn: false, generation: this.generation });
      return;
    }
    this.logoutInFlight = true;
    let result;
    try {
      if (pending) await pending.settled;
      result = await this.syntheticAccount.store.signOut();
    } catch {
      if (!this.disposed) {
        this.fail(
          id,
          "logout_outcome_unknown",
          "Sign-out could not be confirmed.",
          "outcome_unknown",
        );
      }
      return;
    } finally {
      this.logoutInFlight = false;
    }
    if (this.disposed) return;
    this.complete(id, {
      signedIn: false,
      generation: result.generation,
      outcome: result.outcome,
      accountState: "signed_out",
      requiresRelogin: false,
    });
  }

  private async translate(id: string, targetLanguage: string, segments: Segment[]): Promise<void> {
    if (this.inFlight !== null) {
      this.fail(id, "busy", "Another translation is already in flight.");
      return;
    }
    const controller = new AbortController();
    this.inFlight = { id, controller };
    const generation = this.generation;
    try {
      let seq = 0;
      for (const segment of segments) {
        await this.sleep(this.segmentDelayMs, controller.signal);
        if (this.disposed) return;
        if (generation !== this.generation) {
          this.completedIds.add(id);
          this.emit({
            v: 1,
            id,
            event: "error",
            terminal: "cancelled",
            code: "generation_changed",
            message: "Session generation changed during translation.",
          });
          return;
        }
        this.emit({
          v: 1,
          id,
          event: "chunk",
          seq,
          segments: [{ id: segment.id, text: `[${targetLanguage}] ${segment.text}` }],
        });
        seq += 1;
      }
      if (this.disposed) return;
      this.complete(id, { segmentCount: segments.length, generation: this.generation });
    } catch {
      // Abort is the only expected failure of the fake translator.
      if (this.disposed) return;
      this.completedIds.add(id);
      this.emit({
        v: 1,
        id,
        event: "error",
        terminal: "cancelled",
        code: "cancelled",
        message: "Translation was cancelled.",
      });
    } finally {
      // The busy guard means this translation is the only in-flight one.
      this.inFlight = null;
    }
  }

  get drainingLogout(): boolean {
    return this.logoutInFlight;
  }

  /** Disconnect cancels other work but lets accepted logout finish silently. */
  dispose(): void {
    this.disposed = true;
    this.generation += 1;
    this.signedIn = false;
    this.inFlight?.controller.abort();
    this.inFlight = null;
    // Port disconnect, stdin EOF or host death closes any pending
    // loopback listener with the attempt. Nothing is resent.
    this.authInFlight?.controller.abort("auth_disposed");
    this.authInFlight = null;
  }
}
