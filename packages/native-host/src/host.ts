import { SyntheticOAuthFlow, type SyntheticAuthConfig } from "./oauth.ts";
import {
  SyntheticAccountStoreError,
  type SyntheticAccountStore,
  type SyntheticRefreshSimulation,
  type SyntheticSessionAuthority,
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
  /**
   * Synthetic account store seam, slice 4. Only the synthetic
   * entrypoint and tests construct a session with this set; the
   * shipped entrypoint passes nothing, so no account state is read
   * or written there and auth.refresh stays unavailable. No IPC
   * field can supply or alter the store, identity or refresh
   * simulation, and no subject, client, host identity or email ever
   * crosses IPC in either direction.
   */
  syntheticAccount?: SyntheticAccountConfig;
}

export interface SyntheticAccountConfig {
  store: SyntheticAccountStore;
  /**
   * Fixture identity simulating already validated identity output,
   * used only when no synthetic OAuth config is present. When both
   * are present, the subject validated by the OAuth flow is bound
   * instead and this field is ignored.
   */
  identity?: SyntheticValidatedIdentity;
  /** Simulated provider refresh step, run under the store lock. */
  refreshSimulation: SyntheticRefreshSimulation;
}

// Read through a helper: abort and dispose state change across
// awaits, and the type checker's narrowing does not.
function signalAborted(signal: AbortSignal): boolean {
  return signal.aborted;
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
 * Synthetic only. There is no credential and no provider call. The
 * generation counter models the account-switch and logout
 * invalidation a real broker needs. Slice 4 adds an opt-in synthetic
 * account store with a bounded process-shared lock and atomic
 * disposable backing file; it is not production credential storage,
 * and an operating system lock plus user-protected store are still
 * required before any real credential exists.
 */
export class NativeHostSession {
  private readonly emitMessage: (message: HostMessage) => void;
  private readonly segmentDelayMs: number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly onFatal: (() => void) | undefined;
  private readonly syntheticAuth: SyntheticAuthConfig | undefined;
  private readonly syntheticAccount: SyntheticAccountConfig | undefined;
  private accountAuthority: SyntheticSessionAuthority | null = null;
  private greeted = false;
  private disposed = false;
  private generation = 0;
  private signedIn = false;
  private readonly seenIds = new Set<string>();
  private readonly completedIds = new Set<string>();
  private inFlight: { id: string; controller: AbortController } | null = null;
  private authInFlight: { id: string; controller: AbortController } | null = null;
  private refreshInFlight: { id: string; controller: AbortController } | null = null;
  private logoutInFlight: { id: string; controller: AbortController } | null = null;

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

  private disposedNow(): boolean {
    return this.disposed;
  }

  /**
   * Fail closed: cancel in-flight work, emit nothing further, and let
   * the entrypoint drop the connection. The peer reports
   * outcome_unknown for anything in flight, which stays truthful.
   */
  private fatal(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation += 1;
    this.signedIn = false;
    this.inFlight?.controller.abort();
    this.inFlight = null;
    this.authInFlight?.controller.abort("auth_disposed");
    this.authInFlight = null;
    this.refreshInFlight?.controller.abort("auth_disposed");
    this.refreshInFlight = null;
    this.logoutInFlight?.controller.abort("auth_disposed");
    this.logoutInFlight = null;
    this.accountAuthority = null;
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

  private fail(id: string, code: string, message: string): void {
    this.completedIds.add(id);
    this.emit({ v: 1, id, event: "error", terminal: "failed_before_start", code, message });
  }

  private failTerminal(
    id: string,
    terminal: "cancelled" | "failed" | "failed_before_start" | "outcome_unknown",
    code: string,
    message: string,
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
      const capabilities = ["fake-translate"];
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

    switch (request.op) {
      case "status":
        this.complete(request.id, {
          ...this.accountFields(),
          authPending: this.authInFlight !== null || this.refreshInFlight !== null,
        });
        return;
      case "auth.start":
        await this.startAuth(request.id);
        return;
      case "auth.cancel":
        if (this.syntheticAuth === undefined && this.syntheticAccount === undefined) {
          this.fail(request.id, "auth_unavailable", "Sign-in is not available in this prototype.");
        } else if (this.authInFlight !== null) {
          this.authInFlight.controller.abort("auth_cancelled");
          this.complete(request.id, { outcome: "cancelled" });
        } else if (this.refreshInFlight !== null) {
          this.refreshInFlight.controller.abort("auth_cancelled");
          this.complete(request.id, { outcome: "cancelled" });
        } else {
          this.complete(request.id, { outcome: "no_pending_auth" });
        }
        return;
      case "auth.refresh":
        await this.refreshAuth(request.id);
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

  /**
   * Bounded account fields for hello and status. With a synthetic
   * store these come from a fresh store snapshot, so another host
   * process signing in, refreshing or signing out is reflected
   * truthfully and a pending operation reads as uncertain. Without
   * a store the slice 1 and 2 fields are unchanged. Subject, client,
   * host identity and email never appear here.
   */
  private accountFields(): Record<string, unknown> {
    if (this.syntheticAccount === undefined) {
      return { signedIn: this.signedIn, generation: this.generation };
    }
    const snapshot = this.syntheticAccount.store.status();
    return {
      signedIn: snapshot.signedIn,
      generation: snapshot.generation,
      accountState: snapshot.state,
      requiresRelogin: snapshot.requiresRelogin,
    };
  }

  private storeErrorTerminal(error: unknown): {
    terminal: "cancelled" | "failed" | "failed_before_start" | "outcome_unknown";
    code: string;
  } {
    if (error instanceof SyntheticAccountStoreError) {
      switch (error.code) {
        case "cancelled":
          return { terminal: "cancelled", code: "auth_cancelled" };
        case "store_write_unknown":
          return { terminal: "outcome_unknown", code: "auth_commit_unknown" };
        case "stale_revision":
        case "stale_generation":
          return { terminal: "failed", code: "auth_commit_stale" };
        case "store_write_failed":
          return { terminal: "failed", code: "auth_commit_failed" };
        default:
          return { terminal: "failed_before_start", code: error.code };
      }
    }
    return { terminal: "outcome_unknown", code: "auth_commit_unknown" };
  }

  /**
   * One synthetic sign-in attempt, held in flight until its single
   * terminal outcome. A second auth.start replaces a pending attempt:
   * the old listener closes, its state dies with it, and its request
   * ends cancelled. Only a bounded signed-in flag crosses IPC; the
   * authorize URL, state, code, verifier and tokens never do.
   *
   * With a synthetic account store, a completed attempt commits the
   * validated client and subject as a separate account record under
   * the store lock, bound to the store revision observed when the
   * attempt started, so a logout or other change landing in between
   * makes the commit stale instead of resurrecting a session.
   * Cancel before the commit lock is acquired prevents the commit;
   * cancel landing after the atomic commit rolls the local session
   * back with a sign-out before reporting cancelled, and if that
   * rollback cannot be confirmed the outcome is unknown, never a
   * false cancelled.
   */
  private async startAuth(id: string): Promise<void> {
    const account = this.syntheticAccount;
    if (this.syntheticAuth === undefined && account?.identity === undefined) {
      this.fail(id, "auth_unavailable", "Sign-in is not available in this prototype.");
      return;
    }
    if (this.refreshInFlight !== null) {
      this.fail(id, "busy", "A refresh is already in flight.");
      return;
    }
    let expectedRevision: number | undefined;
    if (account !== undefined) {
      const snapshot = account.store.status();
      if (snapshot.state === "unavailable") {
        this.fail(id, "store_unavailable", "Account state is unavailable.");
        return;
      }
      expectedRevision = snapshot.revision;
    }
    this.authInFlight?.controller.abort("auth_replaced");
    const controller = new AbortController();
    const attempt = { id, controller };
    this.authInFlight = attempt;
    this.signedIn = false;
    const generation = this.generation;
    let outcome;
    if (this.syntheticAuth !== undefined) {
      try {
        outcome = await new SyntheticOAuthFlow(this.syntheticAuth).run(controller.signal);
      } catch {
        // The flow returns outcomes instead of throwing; anything that
        // still escapes is an unknown outcome, never a silent retry.
        outcome = { kind: "outcome_unknown", code: "auth_exchange_unknown" } as const;
      }
    } else if (account?.identity !== undefined) {
      // Fixture identity simulating validated identity output. No
      // browser, provider or credential is involved.
      outcome = {
        kind: "completed",
        subject: account.identity.subject,
        clientId: account.identity.clientId,
      } as const;
    } else {
      outcome = { kind: "failed_before_start", code: "auth_unavailable" } as const;
    }
    if (this.disposed) return;
    // Final state-commit boundary. Cancel, logout or replacement can
    // land after identity validation resolves but before this
    // continuation runs, so ownership and the controller are
    // rechecked here, before the slot is cleared: a stale attempt
    // cannot set signedIn, commit an account or claim completion,
    // and clearing only ever removes this attempt's own slot.
    const stillOwner = this.authInFlight === attempt;
    if (stillOwner) this.authInFlight = null;
    if (
      outcome.kind === "completed" &&
      stillOwner &&
      !controller.signal.aborted &&
      generation === this.generation
    ) {
      if (account === undefined) {
        this.signedIn = true;
        this.complete(id, { signedIn: true, generation: this.generation });
        return;
      }
      let committed;
      try {
        committed = await account.store.signIn(
          { clientId: outcome.clientId, subject: outcome.subject },
          {
            ...(expectedRevision === undefined ? {} : { expectedRevision }),
            signal: controller.signal,
          },
        );
      } catch (error) {
        if (this.disposedNow()) return;
        const mapped = this.storeErrorTerminal(error);
        this.failTerminal(id, mapped.terminal, mapped.code, "Sign-in was not completed.");
        return;
      }
      if (this.disposedNow()) return;
      if (signalAborted(controller.signal) || generation !== this.generation) {
        // Cancel or logout landed after the atomic commit. Roll the
        // local session back before reporting cancelled; a logout
        // already waiting on the lock then finds nothing to clear.
        try {
          await account.store.signOut();
        } catch {
          this.failTerminal(
            id,
            "outcome_unknown",
            "auth_commit_unknown",
            "Sign-in outcome could not be confirmed.",
          );
          return;
        }
        this.accountAuthority = null;
        this.failTerminal(id, "cancelled", "auth_cancelled", "Sign-in was not completed.");
        return;
      }
      this.accountAuthority = committed.authority;
      this.signedIn = true;
      this.complete(id, {
        signedIn: true,
        generation: committed.generation,
        accountState: "signed_in",
        requiresRelogin: false,
      });
      return;
    }
    const terminal =
      outcome.kind === "completed"
        ? "cancelled"
        : outcome.kind === "cancelled"
          ? "cancelled"
          : outcome.kind;
    const reason: unknown = controller.signal.reason;
    const code =
      outcome.kind === "completed"
        ? typeof reason === "string" &&
          ["auth_cancelled", "auth_logout", "auth_replaced", "auth_disposed"].includes(reason)
          ? reason
          : "auth_logout"
        : outcome.code;
    this.failTerminal(id, terminal, code, "Sign-in was not completed.");
  }

  /**
   * One synthetic refresh of the active account, as the single
   * writer under the store lock. The authority is read from a fresh
   * snapshot, which is how a restarted host process recovers the
   * persistent synthetic session, and the store rechecks its
   * generation under the lock, so a concurrent refresh in another
   * process makes this one contended or stale instead of a second
   * provider step for the same generation. Revocation clears the
   * session locally and completes truthfully; unknown and cancelled
   * outcomes leave the account uncertain and requiring a fresh
   * sign-in, which status then reports.
   */
  private async refreshAuth(id: string): Promise<void> {
    const account = this.syntheticAccount;
    if (account === undefined) {
      this.fail(id, "auth_unavailable", "Sign-in is not available in this prototype.");
      return;
    }
    if (this.authInFlight !== null || this.refreshInFlight !== null) {
      this.fail(id, "busy", "Another sign-in operation is already in flight.");
      return;
    }
    const snapshot = account.store.status();
    if (snapshot.state === "unavailable") {
      this.fail(id, "store_unavailable", "Account state is unavailable.");
      return;
    }
    if (snapshot.authority === null) {
      this.fail(
        id,
        snapshot.requiresRelogin ? "requires_relogin" : "not_signed_in",
        snapshot.requiresRelogin
          ? "Session outcome is uncertain. Sign in again."
          : "No account is signed in.",
      );
      return;
    }
    const controller = new AbortController();
    const attempt = { id, controller };
    this.refreshInFlight = attempt;
    let result;
    try {
      result = await account.store.refresh(snapshot.authority, account.refreshSimulation, {
        signal: controller.signal,
      });
    } catch (error) {
      if (this.refreshInFlight === attempt) this.refreshInFlight = null;
      if (this.disposed) return;
      const mapped = this.storeErrorTerminal(error);
      this.failTerminal(id, mapped.terminal, mapped.code, "Refresh was not completed.");
      return;
    }
    if (this.refreshInFlight === attempt) this.refreshInFlight = null;
    if (this.disposed) return;
    switch (result.outcome) {
      case "refreshed":
        this.accountAuthority = result.authority;
        this.signedIn = true;
        this.complete(id, {
          signedIn: true,
          generation: result.generation,
          outcome: "refreshed",
          accountState: "signed_in",
          requiresRelogin: false,
        });
        return;
      case "revoked":
        this.accountAuthority = null;
        this.signedIn = false;
        this.complete(id, {
          signedIn: false,
          generation: result.generation,
          outcome: "revoked",
          accountState: "signed_out",
          requiresRelogin: false,
        });
        return;
      case "cancelled":
        this.accountAuthority = null;
        this.signedIn = false;
        this.failTerminal(id, "cancelled", "auth_cancelled", "Refresh was cancelled.");
        return;
      case "outcome_unknown":
        this.accountAuthority = null;
        this.signedIn = false;
        this.failTerminal(
          id,
          "outcome_unknown",
          "refresh_outcome_unknown",
          "Refresh outcome is unknown. Sign in again.",
        );
        return;
    }
  }

  /**
   * Logout cancels in-flight work in this session first, then, with
   * a synthetic store, clears the local session under the store
   * lock and reports only what actually happened: cleared, already
   * signed out, or cleared uncertain state. Contention, malformed
   * state or any other failure to confirm the clear is
   * outcome_unknown, never a false signed-out claim. The host
   * identity, client binding and account record are preserved.
   * Without a store the slice 1 behaviour is unchanged.
   */
  private async logout(id: string): Promise<void> {
    this.generation += 1;
    this.signedIn = false;
    this.inFlight?.controller.abort();
    this.authInFlight?.controller.abort("auth_logout");
    this.refreshInFlight?.controller.abort("auth_logout");
    const account = this.syntheticAccount;
    if (account === undefined) {
      this.complete(id, { signedIn: false, generation: this.generation });
      return;
    }
    const controller = new AbortController();
    const attempt = { id, controller };
    this.logoutInFlight = attempt;
    try {
      const result = await account.store.signOut({ signal: controller.signal });
      if (this.logoutInFlight === attempt) this.logoutInFlight = null;
      if (this.disposed) return;
      this.accountAuthority = null;
      this.complete(id, {
        signedIn: false,
        generation: result.generation,
        outcome: result.outcome,
        accountState: "signed_out",
        requiresRelogin: false,
      });
    } catch {
      if (this.logoutInFlight === attempt) this.logoutInFlight = null;
      if (this.disposed) return;
      this.accountAuthority = null;
      this.failTerminal(
        id,
        "outcome_unknown",
        "logout_outcome_unknown",
        "Sign-out could not be confirmed locally.",
      );
    }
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

  /** Port disconnect or stdin EOF. Cancels work, emits nothing further. */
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
    this.refreshInFlight?.controller.abort("auth_disposed");
    this.refreshInFlight = null;
    this.logoutInFlight?.controller.abort("auth_disposed");
    this.logoutInFlight = null;
    this.accountAuthority = null;
  }
}
