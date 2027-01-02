import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { boundedAwait } from "./oauth.ts";

// Synthetic account store prototype, slice 4. This module models the
// account, generation and cross-process locking rules a real native
// token broker needs, using an explicitly disposable backing store.
//
// It is not production credential storage and must never hold a real
// token, refresh token, ID token or any real-token-like value. The
// backing file is a plaintext JSON fixture that contains only a
// synthetic host identity, the exact issued client binding, validated
// subject identifiers for synthetic accounts, generation counters and
// operation state. It provides no operating system protection. The
// secure backend is still unknown and unqualified: a Windows
// user-protected store (Credential Manager or DPAPI-backed storage),
// a Windows named mutex or equivalent operating system lock, signed
// installation and registration are separate follow-up slices, and
// nothing here claims any of them.
//
// Only tests and the unregistered synthetic host opt in. Directory
// and identity come from host configuration or validated test OAuth,
// never IPC. Host identity and account identifiers stay local.
//
// Platform limitation, stated plainly: Node's standard library has no
// portable file lock or named mutex. The process-shared lock here is
// an exclusive-create lock file with a bounded wait. It is never
// stolen, aged out or broken by timeout, PID checks or heartbeat
// guesses, because none of those can distinguish a dead owner from a
// slow one. If the owner is killed while holding the lock, the lock
// file remains and later writers fail closed as contended; a pending
// operation then reads as uncertain and requires a fresh sign-in.
// Recovery from that state in this prototype is deleting the
// disposable store directory. A production host needs an operating
// system primitive that releases on process death (for example a
// Windows named mutex with abandoned-mutex handling) before any real
// credential exists. That primitive is deliberately not faked here.
//
// Durability fence: a rename being visible is not a durable commit.
// Every write first creates a fence file and fsyncs the directory,
// then renames, then fsyncs the directory again, and only then
// removes the fence. While the fence exists, status reports
// uncertain and no authority from the store may refresh, in this
// process or any other. So a directory fsync failure after the
// rename, which reports the write outcome as unknown, can never
// leave a reopened store exposing the renamed generation as usable
// authority: the fence was durable before the rename and stays
// until a later write commits durably. A crash mid-write likewise
// leaves the fence and fails closed. Recovery is a fresh
// immediate sign-in or a sign-out, each of which clears the fence
// only after its own durable commit; a delayed sign-in ticket
// minted before the fence appeared is not recovery and can never
// clear it. Deleting the disposable directory also resets.

export const SYNTHETIC_STORE_FILENAME = "synthetic-account-store.json";
const LOCK_FILENAME = "synthetic-account-store.lock";
const FENCE_FILENAME = "synthetic-account-store.uncertain";
const TEMP_PREFIX = ".synthetic-account-store.json.tmp-";
const STORE_KIND = "glotterfly-synthetic-account-store";
const MAX_STORE_BYTES = 65_536;
const MAX_ACCOUNTS = 8;
const LOCK_POLL_MS = 15;

const CLIENT_ID = /^[A-Za-z0-9._~-]{1,128}$/;
const HOST_ID = /^synthetic-host-[A-Za-z0-9_-]{16,64}$/;
const OPERATION_ID = /^[A-Za-z0-9_-]{16,64}$/;

/**
 * Identity that has already passed cryptographic validation upstream
 * (slice 2 checks signature, issuer, exact audience, expiry and
 * nonce, then hands the bounded subject to the host). Email and
 * display identity are deliberately not fields: they are never an
 * account key and are never stored. A caller may supply an identity
 * of this shape only as validated output or a prevalidated test
 * fixture. IPC can never supply one.
 */
export interface SyntheticValidatedIdentity {
  clientId: string;
  subject: string;
}

/**
 * Generation-bound session authority, held only in host memory. It is
 * not a token and carries no secret. Any sign-in, refresh commit,
 * sign-out or revocation increments the account generation, so an
 * authority captured before that change can never commit or refresh
 * again, including after a restart or in another host process.
 */
export interface SyntheticSessionAuthority {
  clientId: string;
  subject: string;
  generation: number;
  /**
   * Persisted host/installation epoch this authority was issued
   * under. Deleting the disposable directory and signing in again
   * creates a distinct host, so an authority from the previous
   * installation can never act on the new one even when client,
   * subject and generation all coincide. Host-side only.
   */
  hostId: string;
}

export type SyntheticAccountState =
  "signed_out" | "signed_in" | "uncertain_requires_relogin" | "unavailable";

export interface SyntheticAccountSnapshot {
  state: SyntheticAccountState;
  signedIn: boolean;
  requiresRelogin: boolean;
  /** Active account generation, or 0 when no account is active. */
  generation: number;
  /** Monotonic store revision, 0 before the store is first created. */
  revision: number;
  /** True once a stable synthetic host identity has been created. */
  hostBound: boolean;
  /**
   * Persisted host/installation epoch, or null before creation.
   * Host-side only, like authority. This snapshot value is not a
   * sign-in fence: a delayed commit is fenced only by the
   * complete ticket beginSignIn mints, never by fields copied
   * out of a snapshot. Never serialise into IPC.
   */
  hostId: string | null;
  /** Host-side only. Never serialise this into an IPC message. */
  authority: SyntheticSessionAuthority | null;
}

export type SyntheticStoreErrorCode =
  | "store_lock_contended"
  | "store_malformed"
  | "store_unavailable"
  | "store_write_failed"
  | "store_write_unknown"
  | "client_binding_mismatch"
  | "stale_generation"
  | "stale_revision"
  | "not_signed_in"
  | "requires_relogin"
  | "account_limit"
  | "cancelled";

export class SyntheticAccountStoreError extends Error {
  readonly code: SyntheticStoreErrorCode;
  constructor(code: SyntheticStoreErrorCode) {
    // Fixed text only. Errors never reflect file contents, subjects,
    // client identifiers or paths.
    super("Synthetic account store operation failed.");
    this.name = "SyntheticAccountStoreError";
    this.code = code;
  }
}

/**
 * Simulated provider refresh step, injected host-side. It stands in
 * for the one network refresh a real broker would make while holding
 * the lock. "revoked" is a definitive provider rejection of the
 * session; "unknown" is a transport failure where rotation may or
 * may not have happened. Neither is ever retried by the store.
 */
export type SyntheticRefreshSimulation = (
  signal: AbortSignal,
) => Promise<"ok" | "revoked" | "unknown">;

export interface SyntheticAccountStoreOptions {
  /** Disposable directory, host-side configuration only. */
  directory: string;
  /** Exact issued client this host installation is bound to. */
  expectedClientId: string;
  /** Bounded lock wait. Default 2000, allowed 0 to 10000. */
  lockTimeoutMs?: number;
  /** Bounded refresh simulation wait. Default 30000, allowed 1 to 120000. */
  operationTimeoutMs?: number;
  /**
   * Test-only fault injection at the real storage boundary. Called
   * after the temporary file is written and fsynced, before the
   * atomic rename. Throwing simulates a crash at that point: the
   * previous store file must remain intact and readable.
   */
  faultInjection?: { afterTempFsync?: () => void };
}

export interface SyntheticSignInResult {
  authority: SyntheticSessionAuthority;
  generation: number;
  revision: number;
}

/**
 * Complete fence for a delayed sign-in commit, minted by
 * beginSignIn at the actual attempt start and held only in host
 * memory. The host epoch is always a durable non-null installation
 * identity: beginSignIn creates and durably writes the signed-out
 * store first when none exists, so a ticket never carries the null
 * epoch or revision 0 of an absent store. commitSignIn requires
 * this whole ticket, matches both fields exactly and refuses
 * while a durability fence is present, so a logout,
 * a reset that recreates the directory, or a new installation that
 * reaches the same revision can never satisfy a ticket minted
 * under the previous state. There is no partial-ticket form.
 * Host-side only, like authority. Never serialise into IPC.
 */
export interface SyntheticSignInAttempt {
  hostId: string;
  revision: number;
}

export type SyntheticRefreshResult =
  | { outcome: "refreshed"; authority: SyntheticSessionAuthority; generation: number }
  | { outcome: "revoked"; generation: number }
  | { outcome: "outcome_unknown"; generation: number; requiresRelogin: true }
  | { outcome: "cancelled"; generation: number; requiresRelogin: true };

export interface SyntheticSignOutResult {
  outcome: "cleared" | "already_signed_out" | "cleared_uncertain";
  generation: number;
}

type AccountRecordState = "active" | "signed_out" | "revoked" | "uncertain";

interface AccountRecord {
  clientId: string;
  subject: string;
  generation: number;
  state: AccountRecordState;
  refreshCount: number;
}

interface PendingOperation {
  kind: "refresh" | "sign_out";
  clientId: string;
  subject: string;
  baseGeneration: number;
  operationId: string;
}

interface StoreState {
  version: 1;
  kind: typeof STORE_KIND;
  hostId: string;
  clientBinding: string;
  revision: number;
  activeAccount: { clientId: string; subject: string } | null;
  accounts: AccountRecord[];
  pendingOperation: PendingOperation | null;
}

function boundedInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new SyntheticAccountStoreError("store_unavailable");
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  const keys = Object.keys(record);
  return keys.length === allowed.length && keys.every((key) => allowed.includes(key));
}

function validSubject(subject: unknown): subject is string {
  if (typeof subject !== "string" || subject.length < 1 || subject.length > 256) return false;
  if (/\s/u.test(subject)) return false;
  for (const char of subject) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return true;
}

function validIdentity(value: {
  clientId: unknown;
  subject: unknown;
}): value is { clientId: string; subject: string } {
  return (
    typeof value.clientId === "string" &&
    CLIENT_ID.test(value.clientId) &&
    validSubject(value.subject)
  );
}

function validCounter(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value < Number.MAX_SAFE_INTEGER
  );
}

/**
 * A delayed-commit ticket is complete or it is nothing: exactly the
 * epoch and revision fields, a non-null installation epoch in the
 * minted format, and a revision a created store can actually carry.
 * A revision-only, epoch-only or null-epoch value captured from a
 * status snapshot is not a ticket and never commits.
 */
function validSignInAttempt(value: unknown): value is SyntheticSignInAttempt {
  if (!isRecord(value) || !exactKeys(value, ["hostId", "revision"])) return false;
  return (
    typeof value["hostId"] === "string" &&
    HOST_ID.test(value["hostId"]) &&
    validCounter(value["revision"]) &&
    value["revision"] >= 1
  );
}

function sameIdentity(
  a: { clientId: string; subject: string },
  b: { clientId: string; subject: string },
): boolean {
  return a.clientId === b.clientId && a.subject === b.subject;
}

/**
 * Strict schema validation for the disposable backing file. Any
 * deviation (partial write, unknown field, duplicate account, active
 * account that does not exist, pending operation that does not match
 * the active account, out-of-bound counters) is malformed and fails
 * closed. Malformed state is never overwritten, repaired or guessed
 * at, because a guess could resurrect a signed-out or revoked
 * session.
 */
function parseStoreState(value: unknown): StoreState | null {
  if (!isRecord(value)) return null;
  if (
    !exactKeys(value, [
      "version",
      "kind",
      "hostId",
      "clientBinding",
      "revision",
      "activeAccount",
      "accounts",
      "pendingOperation",
    ])
  ) {
    return null;
  }
  const { hostId, clientBinding, revision, activeAccount, accounts, pendingOperation } = value;
  if (value["version"] !== 1 || value["kind"] !== STORE_KIND) return null;
  if (typeof hostId !== "string" || !HOST_ID.test(hostId)) return null;
  if (typeof clientBinding !== "string" || !CLIENT_ID.test(clientBinding)) return null;
  if (!validCounter(revision) || revision < 1) return null;
  if (!Array.isArray(accounts) || accounts.length > MAX_ACCOUNTS) return null;

  const records: AccountRecord[] = [];
  for (const item of accounts) {
    if (!isRecord(item)) return null;
    if (!exactKeys(item, ["clientId", "subject", "generation", "state", "refreshCount"])) {
      return null;
    }
    const { generation, state, refreshCount } = item;
    const identity = { clientId: item["clientId"], subject: item["subject"] };
    if (!validIdentity(identity)) return null;
    if (identity.clientId !== clientBinding) return null;
    if (!validCounter(generation) || generation < 1) return null;
    if (!validCounter(refreshCount)) return null;
    if (
      state !== "active" &&
      state !== "signed_out" &&
      state !== "revoked" &&
      state !== "uncertain"
    ) {
      return null;
    }
    const record: AccountRecord = {
      clientId: identity.clientId,
      subject: identity.subject,
      generation,
      state,
      refreshCount,
    };
    if (records.some((existing) => sameIdentity(existing, record))) return null;
    records.push(record);
  }

  let active: { clientId: string; subject: string } | null = null;
  if (activeAccount !== null) {
    if (!isRecord(activeAccount) || !exactKeys(activeAccount, ["clientId", "subject"])) {
      return null;
    }
    if (
      !validIdentity({ clientId: activeAccount["clientId"], subject: activeAccount["subject"] })
    ) {
      return null;
    }
    const activeIdentity = {
      clientId: activeAccount["clientId"] as string,
      subject: activeAccount["subject"] as string,
    };
    active = activeIdentity;
    const record = records.find((candidate) => sameIdentity(candidate, activeIdentity));
    if (record?.state !== "active") return null;
  }
  // Exactly the active account, if any, may carry the active state.
  for (const record of records) {
    const isActive = active !== null && sameIdentity(record, active);
    if (isActive !== (record.state === "active")) return null;
  }

  let pending: PendingOperation | null = null;
  if (pendingOperation !== null) {
    if (!isRecord(pendingOperation)) return null;
    if (
      !exactKeys(pendingOperation, ["kind", "clientId", "subject", "baseGeneration", "operationId"])
    ) {
      return null;
    }
    const { kind, baseGeneration, operationId } = pendingOperation;
    if (kind !== "refresh" && kind !== "sign_out") return null;
    const identity = {
      clientId: pendingOperation["clientId"],
      subject: pendingOperation["subject"],
    };
    if (!validIdentity(identity)) return null;
    if (!validCounter(baseGeneration) || baseGeneration < 1) return null;
    if (typeof operationId !== "string" || !OPERATION_ID.test(operationId)) return null;
    const pendingOperationValue: PendingOperation = {
      kind,
      clientId: identity.clientId,
      subject: identity.subject,
      baseGeneration,
      operationId,
    };
    pending = pendingOperationValue;
    // A pending operation is only ever recorded against the active
    // account at its current generation, before the external step.
    if (active === null || !sameIdentity(pendingOperationValue, active)) return null;
    const record = records.find((candidate) => sameIdentity(candidate, pendingOperationValue));
    if (record?.generation !== baseGeneration) return null;
  }

  return {
    version: 1,
    kind: STORE_KIND,
    hostId,
    clientBinding,
    revision,
    activeAccount: active,
    accounts: records,
    pendingOperation: pending,
  };
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new SyntheticAccountStoreError("cancelled"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new SyntheticAccountStoreError("cancelled"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class SyntheticAccountStore {
  private readonly directory: string;
  private readonly expectedClientId: string;
  private readonly lockTimeoutMs: number;
  private readonly operationTimeoutMs: number;
  private readonly faultInjection: { afterTempFsync?: () => void } | undefined;

  constructor(options: SyntheticAccountStoreOptions) {
    if (!CLIENT_ID.test(options.expectedClientId) || options.directory.length === 0) {
      throw new SyntheticAccountStoreError("store_unavailable");
    }
    this.directory = options.directory;
    this.expectedClientId = options.expectedClientId;
    this.lockTimeoutMs = boundedInt(options.lockTimeoutMs, 2_000, 0, 10_000);
    this.operationTimeoutMs = boundedInt(options.operationTimeoutMs, 30_000, 1, 120_000);
    this.faultInjection = options.faultInjection;
  }

  private get storePath(): string {
    return join(this.directory, SYNTHETIC_STORE_FILENAME);
  }

  private get lockPath(): string {
    return join(this.directory, LOCK_FILENAME);
  }

  private get fencePath(): string {
    return join(this.directory, FENCE_FILENAME);
  }

  /**
   * Read-only snapshot. The atomic rename write path means a reader
   * always sees either the whole previous file or the whole next
   * file, so status needs no lock and can report a pending operation
   * in another process as uncertain instead of guessing. Malformed,
   * oversize, symlinked or client-mismatched state reads as
   * unavailable and never as signed in.
   */
  status(): SyntheticAccountSnapshot {
    let state: StoreState | null;
    let fenced: boolean;
    try {
      state = this.readState();
      fenced = this.isFenced();
    } catch {
      return {
        state: "unavailable",
        signedIn: false,
        requiresRelogin: false,
        generation: 0,
        revision: 0,
        hostBound: false,
        hostId: null,
        authority: null,
      };
    }
    if (fenced) {
      // A write renamed, or may have renamed, without its directory
      // fsync settling, or a writer died mid-write. The visible
      // file, including any next-generation active record in it, is
      // not a durable commit and exposes no authority. Only a fresh
      // immediate sign-in or a sign-out that commits durably
      // clears this; a delayed ticket minted before the fence
      // appeared does not.
      const activeAccount = state?.activeAccount ?? null;
      const active =
        activeAccount === null
          ? undefined
          : state?.accounts.find((record) => sameIdentity(record, activeAccount));
      return {
        state: "uncertain_requires_relogin",
        signedIn: false,
        requiresRelogin: true,
        generation: state?.pendingOperation?.baseGeneration ?? active?.generation ?? 0,
        revision: state?.revision ?? 0,
        hostBound: state !== null,
        hostId: state?.hostId ?? null,
        authority: null,
      };
    }
    if (state === null) {
      return {
        state: "signed_out",
        signedIn: false,
        requiresRelogin: false,
        generation: 0,
        revision: 0,
        hostBound: false,
        hostId: null,
        authority: null,
      };
    }
    if (state.pendingOperation !== null) {
      // An operation was recorded before its external step and has
      // not committed. It may still be running in another process,
      // or its owner may have died. Either way the recorded
      // generation is not usable authority on its own and no second
      // refresh of it may start; the truthful report is uncertain.
      // The candidate authority is host-side only so a refresh can
      // wait bounded on the lock and let the store recheck the
      // exact generation under it: contended while the owner runs,
      // stale after it commits, settled uncertain if the owner is
      // gone and the intent never committed.
      return {
        state: "uncertain_requires_relogin",
        signedIn: false,
        requiresRelogin: true,
        generation: state.pendingOperation.baseGeneration,
        revision: state.revision,
        hostBound: true,
        hostId: state.hostId,
        authority: {
          clientId: state.pendingOperation.clientId,
          subject: state.pendingOperation.subject,
          generation: state.pendingOperation.baseGeneration,
          hostId: state.hostId,
        },
      };
    }
    const active =
      state.activeAccount === null
        ? undefined
        : state.accounts.find(
            (record) => state.activeAccount !== null && sameIdentity(record, state.activeAccount),
          );
    if (active === undefined) {
      const uncertain = state.accounts.some((record) => record.state === "uncertain");
      return {
        state: uncertain ? "uncertain_requires_relogin" : "signed_out",
        signedIn: false,
        requiresRelogin: uncertain,
        generation: 0,
        revision: state.revision,
        hostBound: true,
        hostId: state.hostId,
        authority: null,
      };
    }
    return {
      state: "signed_in",
      signedIn: true,
      requiresRelogin: false,
      generation: active.generation,
      revision: state.revision,
      hostBound: true,
      hostId: state.hostId,
      authority: {
        clientId: active.clientId,
        subject: active.subject,
        generation: active.generation,
        hostId: state.hostId,
      },
    };
  }

  async refreshStatus(signal: AbortSignal): Promise<SyntheticAccountSnapshot> {
    const snapshot = this.status();
    if (snapshot.authority || !snapshot.requiresRelogin) return snapshot;
    // A live writer also raises the fence. Never follow it to a different session.
    return this.withLock(signal, () => {
      const current = this.status();
      if (
        current.authority &&
        (current.hostId !== snapshot.hostId || current.revision !== snapshot.revision)
      ) {
        throw new SyntheticAccountStoreError("stale_revision");
      }
      return current;
    });
  }

  /**
   * Start a delayed sign-in attempt and mint its complete fence
   * ticket. Call this at the actual attempt start, before any
   * external validation step the commit will wait on, and hand the
   * ticket to commitSignIn. Under the lock, an absent store is
   * first created as a durable signed-out state, so the ticket
   * always carries a non-null installation epoch and a real
   * revision, never the null epoch and revision 0 a status
   * snapshot reports for an absent store. An existing store is
   * left untouched and the ticket names its current epoch and
   * revision. While a durability fence is present the visible
   * state is not a settled commit, so no ticket is minted from
   * it: recovery from that state is a fresh immediate signIn or
   * signOut, after which a new attempt can begin.
   */
  async beginSignIn(options: { signal?: AbortSignal } = {}): Promise<SyntheticSignInAttempt> {
    return this.withLock(options.signal, () => {
      if (this.isFenced()) {
        throw new SyntheticAccountStoreError("requires_relogin");
      }
      const existing = this.readState();
      if (existing !== null) {
        this.assertBinding(existing);
        return { hostId: existing.hostId, revision: existing.revision };
      }
      const initial = this.initialState();
      initial.revision += 1;
      this.writeState(initial);
      return { hostId: initial.hostId, revision: initial.revision };
    });
  }

  /**
   * Immediate direct sign-in helper: establish a fresh session
   * for an already validated identity in this same step, with no
   * delay between validation and commit for a logout or reset to
   * land in. It takes no fence because there is no attempt window
   * to fence. A caller whose commit waits on anything external
   * must not use this helper for the delayed commit; it begins
   * with beginSignIn and commits with commitSignIn instead.
   */
  async signIn(
    identity: SyntheticValidatedIdentity,
    options: { signal?: AbortSignal } = {},
  ): Promise<SyntheticSignInResult> {
    return this.commitSignInInternal(identity, null, options.signal);
  }

  /**
   * Delayed sign-in commit. The complete ticket from beginSignIn
   * is mandatory: both its installation epoch and its revision
   * must still match the store exactly under the lock. A logout,
   * refresh or other sign-in in between advances the revision, a
   * reset recreates the directory under a new epoch (or leaves it
   * absent), and either makes this commit stale instead of
   * resurrecting a session. A partial, null-epoch or otherwise
   * malformed ticket is refused the same way; there is no
   * optional-field form that skips either check. While a
   * durability fence is present this commit also refuses, even
   * when the ticket still matches: a failed logout or refresh
   * write can leave the fence at the ticket revision, and only
   * a fresh immediate signIn or signOut recovers that state,
   * never a ticket minted before the fence appeared.
   */
  async commitSignIn(
    identity: SyntheticValidatedIdentity,
    attempt: SyntheticSignInAttempt,
    options: { signal?: AbortSignal } = {},
  ): Promise<SyntheticSignInResult> {
    if (!validSignInAttempt(attempt)) {
      throw new SyntheticAccountStoreError("stale_revision");
    }
    return this.commitSignInInternal(identity, attempt, options.signal);
  }

  /**
   * Shared commit for the immediate helper (attempt null, no
   * window to fence) and the delayed path (complete ticket,
   * matched exactly). The exact issued client must match this
   * installation binding; a different client, even with the same
   * subject, is refused and leaves every existing record
   * untouched. Signing in switches the single active account:
   * the previous account is signed out locally with a generation
   * bump, so its authority dies. A fresh sign-in is also the
   * recovery path from uncertain or revoked state, and it always
   * creates a new generation; revoked or stale authority itself
   * is never reopened.
   */
  private async commitSignInInternal(
    identity: SyntheticValidatedIdentity,
    attempt: SyntheticSignInAttempt | null,
    signal: AbortSignal | undefined,
  ): Promise<SyntheticSignInResult> {
    if (!validIdentity(identity)) {
      throw new SyntheticAccountStoreError("store_unavailable");
    }
    if (identity.clientId !== this.expectedClientId) {
      throw new SyntheticAccountStoreError("client_binding_mismatch");
    }
    return this.withLock(signal, () => {
      const existing = this.readState();
      if (attempt !== null && this.isFenced()) {
        // The visible state is not a settled commit. A delayed
        // ticket minted before the fence appeared must not clear
        // it as if it were fresh recovery, even when a failed
        // write left the revision exactly where the ticket
        // expects it. No mutation happens on this refusal.
        throw new SyntheticAccountStoreError("requires_relogin");
      }
      const attemptMatches =
        attempt === null ||
        (existing !== null &&
          existing.hostId === attempt.hostId &&
          existing.revision === attempt.revision);
      if (!attemptMatches) {
        throw new SyntheticAccountStoreError("stale_revision");
      }
      const state = existing ?? this.initialState();
      this.assertBinding(state);
      this.settlePendingAsUncertain(state);
      let record = state.accounts.find((candidate) => sameIdentity(candidate, identity));
      if (record === undefined) {
        if (state.accounts.length >= MAX_ACCOUNTS) {
          throw new SyntheticAccountStoreError("account_limit");
        }
        record = {
          clientId: identity.clientId,
          subject: identity.subject,
          generation: 0,
          state: "signed_out",
          refreshCount: 0,
        };
        state.accounts.push(record);
      }
      for (const other of state.accounts) {
        if (other !== record && other.state === "active") {
          other.state = "signed_out";
          other.generation += 1;
        }
      }
      record.generation += 1;
      record.state = "active";
      state.activeAccount = { clientId: record.clientId, subject: record.subject };
      state.pendingOperation = null;
      state.revision += 1;
      this.writeState(state);
      return {
        authority: {
          clientId: record.clientId,
          subject: record.subject,
          generation: record.generation,
          hostId: state.hostId,
        },
        generation: record.generation,
        revision: state.revision,
      };
    });
  }

  /**
   * Refresh the session named by a generation-bound authority, as
   * the single writer. The lock is held across the simulated
   * provider step, and a pending-operation intent is durably
   * recorded before that step starts. A second process therefore
   * either waits bounded and then finds its generation stale, or
   * fails closed as contended; the simulation runs at most once per
   * generation. If the owner is killed mid-refresh, the intent and
   * the lock remain, status reports uncertain, and no restart can
   * refresh that generation again.
   */
  async refresh(
    authority: SyntheticSessionAuthority,
    simulate: SyntheticRefreshSimulation,
    options: { signal?: AbortSignal } = {},
  ): Promise<SyntheticRefreshResult> {
    return this.withLock(options.signal, async () => {
      const state = this.readState();
      if (this.isFenced()) {
        // A previous write's durability never settled. No authority
        // from this store, including a visible next generation the
        // unknown write renamed into place, may refresh. The
        // simulation must not run; fresh sign-in is the way back.
        throw new SyntheticAccountStoreError("requires_relogin");
      }
      if (state === null) throw new SyntheticAccountStoreError("not_signed_in");
      this.assertBinding(state);
      if (state.pendingOperation !== null) {
        // A previous operation recorded intent and never committed,
        // and this process now holds the lock, so that owner is
        // gone. Settle it as uncertain durably instead of letting
        // any authority from that generation act again.
        const generation = state.pendingOperation.baseGeneration;
        this.settlePendingAsUncertain(state);
        state.revision += 1;
        this.writeState(state);
        return { outcome: "outcome_unknown", generation, requiresRelogin: true } as const;
      }
      const record = state.accounts.find((candidate) => sameIdentity(candidate, authority));
      if (
        record === undefined ||
        state.activeAccount === null ||
        !sameIdentity(record, state.activeAccount)
      ) {
        throw new SyntheticAccountStoreError(
          record?.state === "uncertain" ? "requires_relogin" : "not_signed_in",
        );
      }
      if (record.state !== "active") {
        throw new SyntheticAccountStoreError(
          record.state === "uncertain" ? "requires_relogin" : "not_signed_in",
        );
      }
      if (
        authority.clientId !== this.expectedClientId ||
        authority.generation !== record.generation ||
        authority.hostId !== state.hostId
      ) {
        throw new SyntheticAccountStoreError("stale_generation");
      }
      const baseGeneration = record.generation;
      state.pendingOperation = {
        kind: "refresh",
        clientId: record.clientId,
        subject: record.subject,
        baseGeneration,
        operationId: randomBytes(16).toString("base64url"),
      };
      state.revision += 1;
      this.writeState(state);

      const controller = new AbortController();
      const simulated = await boundedAwait(
        options.signal ?? new AbortController().signal,
        this.operationTimeoutMs,
        () => simulate(controller.signal),
        () => {
          controller.abort();
        },
      );

      // Cancellation can land after the bounded wait settles with a
      // value but before this continuation runs. Recheck it before
      // any final commit: a cancelled refresh settles uncertain
      // below and never reports refreshed or revoked success.
      const cancelledAfterSettle = simulated.kind === "value" && options.signal?.aborted === true;

      if (simulated.kind === "value" && simulated.value === "ok" && !cancelledAfterSettle) {
        record.generation += 1;
        record.refreshCount += 1;
        state.pendingOperation = null;
        state.revision += 1;
        try {
          this.writeState(state);
        } catch {
          // The provider step succeeded but the commit did not land
          // cleanly. The pending intent still on disk (or a commit
          // whose durability is unknown) means this generation must
          // not be refreshed again; report unknown, never refreshed.
          return {
            outcome: "outcome_unknown",
            generation: baseGeneration,
            requiresRelogin: true,
          } as const;
        }
        return {
          outcome: "refreshed",
          authority: {
            clientId: record.clientId,
            subject: record.subject,
            generation: record.generation,
            hostId: state.hostId,
          },
          generation: record.generation,
        } as const;
      }

      if (simulated.kind === "value" && simulated.value === "revoked" && !cancelledAfterSettle) {
        record.generation += 1;
        record.state = "revoked";
        state.activeAccount = null;
        state.pendingOperation = null;
        state.revision += 1;
        try {
          this.writeState(state);
        } catch {
          return {
            outcome: "outcome_unknown",
            generation: baseGeneration,
            requiresRelogin: true,
          } as const;
        }
        return { outcome: "revoked", generation: record.generation } as const;
      }

      // Cancel, deadline, definitive simulation error and unknown
      // transport outcome all land here. Rotation may or may not
      // have happened, so the generation is settled uncertain and
      // cleared locally; a fresh sign-in is the only way back. The
      // caller still hears cancelled only when it asked to cancel.
      record.generation += 1;
      record.state = "uncertain";
      state.activeAccount = null;
      state.pendingOperation = null;
      state.revision += 1;
      try {
        this.writeState(state);
      } catch {
        // Pending intent remains on disk, which reads as uncertain
        // too. Either way the outcome below stays truthful.
      }
      if (simulated.kind === "cancelled" || cancelledAfterSettle) {
        return { outcome: "cancelled", generation: baseGeneration, requiresRelogin: true } as const;
      }
      return {
        outcome: "outcome_unknown",
        generation: baseGeneration,
        requiresRelogin: true,
      } as const;
    });
  }

  /**
   * Sign out locally and report only what actually happened. The
   * host identity, client binding and account record are preserved
   * across sign-out; only session authority is cleared, with a
   * generation bump so stale commits and refreshes stay dead. A
   * pending intent is recorded before the clear commits, so a kill
   * mid-sign-out reads as uncertain rather than signed in or falsely
   * cleared. Contention or malformed state throws instead of
   * claiming a clear that did not happen. This is local clear only;
   * it makes no provider revocation claim.
   */
  async signOut(options: { signal?: AbortSignal } = {}): Promise<SyntheticSignOutResult> {
    return this.withLock(options.signal, () => {
      const state = this.readState();
      if (state === null) {
        // An explicit logout is a durable fence even when no store
        // exists yet: create the signed-out state under a fresh
        // epoch so no ticket minted before this logout, and no
        // null-epoch snapshot value, can commit after it.
        const initial = this.initialState();
        initial.revision += 1;
        this.writeState(initial);
        return { outcome: "already_signed_out", generation: 0 } as const;
      }
      this.assertBinding(state);
      if (state.pendingOperation !== null) {
        const generation = state.pendingOperation.baseGeneration;
        this.settlePendingAsUncertain(state);
        this.clearUncertain(state);
        state.pendingOperation = null;
        state.revision += 1;
        this.writeState(state);
        return { outcome: "cleared_uncertain", generation } as const;
      }
      const active =
        state.activeAccount === null
          ? undefined
          : state.accounts.find(
              (record) => state.activeAccount !== null && sameIdentity(record, state.activeAccount),
            );
      if (active === undefined) {
        const generation = this.clearUncertain(state);
        if (generation === 0) {
          // Already signed out still advances the durable fence, so
          // a pending sign-in captured before this explicit logout
          // cannot commit after it.
          state.revision += 1;
          this.writeState(state);
          return { outcome: "already_signed_out", generation: 0 } as const;
        }
        state.revision += 1;
        this.writeState(state);
        return { outcome: "cleared_uncertain", generation } as const;
      }
      state.pendingOperation = {
        kind: "sign_out",
        clientId: active.clientId,
        subject: active.subject,
        baseGeneration: active.generation,
        operationId: randomBytes(16).toString("base64url"),
      };
      state.revision += 1;
      this.writeState(state);
      active.generation += 1;
      active.state = "signed_out";
      // A global local logout clears every uncertain record too, in
      // the same final write, so it never reports cleared while
      // another account still reads uncertain afterwards.
      this.clearUncertain(state);
      state.activeAccount = null;
      state.pendingOperation = null;
      state.revision += 1;
      this.writeState(state);
      return { outcome: "cleared", generation: active.generation } as const;
    });
  }

  private initialState(): StoreState {
    return {
      version: 1,
      kind: STORE_KIND,
      // Stable opaque host identity, created once under the lock on
      // first sign-in and preserved across sign-out and restart.
      // Deleting the disposable directory is the only reset, and it
      // creates a new identity rather than reopening the old one.
      hostId: `synthetic-host-${randomBytes(16).toString("base64url")}`,
      clientBinding: this.expectedClientId,
      revision: 0,
      activeAccount: null,
      accounts: [],
      pendingOperation: null,
    };
  }

  private assertBinding(state: StoreState): void {
    if (state.clientBinding !== this.expectedClientId) {
      throw new SyntheticAccountStoreError("client_binding_mismatch");
    }
  }

  /**
   * Clear every uncertain record locally with a generation bump, so
   * sign-out never reports signed out while another account record
   * still reads uncertain. Returns the highest cleared generation,
   * or 0 when nothing was uncertain.
   */
  private clearUncertain(state: StoreState): number {
    let generation = 0;
    for (const record of state.accounts) {
      if (record.state !== "uncertain") continue;
      record.state = "signed_out";
      record.generation += 1;
      generation = Math.max(generation, record.generation);
    }
    return generation;
  }

  /**
   * Settle a recorded-but-uncommitted operation as uncertain. The
   * caller must hold the lock, which proves the previous owner no
   * longer holds it. The account generation moves so the pending
   * generation can never act again.
   */
  private settlePendingAsUncertain(state: StoreState): void {
    const pending = state.pendingOperation;
    if (pending === null) return;
    const record = state.accounts.find((candidate) => sameIdentity(candidate, pending));
    if (record !== undefined) {
      record.generation += 1;
      record.state = "uncertain";
    }
    state.activeAccount = null;
    state.pendingOperation = null;
  }

  private ensureDirectory(): void {
    try {
      if (!existsSync(this.directory)) {
        mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      }
      const info = lstatSync(this.directory);
      if (info.isDirectory() && !info.isSymbolicLink()) return;
    } catch {
      throw new SyntheticAccountStoreError("store_unavailable");
    }
    throw new SyntheticAccountStoreError("store_unavailable");
  }

  /**
   * Read and strictly validate the backing file. Absent file means
   * never created. Anything else unreadable, oversize, symlinked or
   * malformed throws; callers fail closed and never overwrite it.
   */
  private readState(): StoreState | null {
    let directoryInfo;
    try {
      directoryInfo = lstatSync(this.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new SyntheticAccountStoreError("store_unavailable");
    }
    if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) {
      throw new SyntheticAccountStoreError("store_unavailable");
    }
    let info;
    try {
      info = lstatSync(this.storePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new SyntheticAccountStoreError("store_unavailable");
    }
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_STORE_BYTES) {
      throw new SyntheticAccountStoreError("store_malformed");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.storePath, "utf8")) as unknown;
    } catch {
      throw new SyntheticAccountStoreError("store_malformed");
    }
    const state = parseStoreState(parsed);
    if (state === null) throw new SyntheticAccountStoreError("store_malformed");
    if (state.clientBinding !== this.expectedClientId) {
      throw new SyntheticAccountStoreError("client_binding_mismatch");
    }
    return state;
  }

  /**
   * Atomic durable update at the real storage boundary: write a
   * fresh temporary file in the same directory with exclusive
   * create and fsync it, create the durability fence and fsync the
   * directory so the fence is durable first, rename over the store
   * file, fsync the directory again, and only then remove the
   * fence. A crash before the fence leaves the previous file
   * intact and an orphan temporary file that readers ignore and the
   * next writer cleans up under the lock. A failure at or after the
   * fence leaves the fence in place and reports the outcome as
   * unknown, so a visible rename whose durability never settled
   * reads as uncertain to every reader instead of exposing the
   * renamed generation. A recovery sign-in or sign-out write finds
   * the fence already present and removes it only after its own
   * rename and directory fsync succeed. Directory fsync is not
   * available on Windows through Node; there the rename still
   * replaces atomically and the fence still fences concurrent
   * readers and a mid-write crash, but power-loss durability is
   * unclaimed, which is part of the documented platform limitation.
   */
  private writeState(state: StoreState): void {
    this.cleanupTempFiles();
    const body = `${JSON.stringify(state, null, 2)}\n`;
    if (Buffer.byteLength(body, "utf8") > MAX_STORE_BYTES) {
      throw new SyntheticAccountStoreError("store_write_failed");
    }
    const tempPath = join(this.directory, `${TEMP_PREFIX}${randomBytes(12).toString("base64url")}`);
    let fd: number;
    try {
      fd = openSync(tempPath, "wx", 0o600);
    } catch {
      throw new SyntheticAccountStoreError("store_write_failed");
    }
    try {
      writeFileSync(fd, body, "utf8");
      fsyncSync(fd);
    } catch {
      closeSync(fd);
      throw new SyntheticAccountStoreError("store_write_failed");
    }
    closeSync(fd);
    try {
      this.faultInjection?.afterTempFsync?.();
    } catch {
      throw new SyntheticAccountStoreError("store_write_failed");
    }
    this.createFence();
    try {
      renameSync(tempPath, this.storePath);
    } catch {
      // The fence is already durable and stays: whether the rename
      // landed is not something this failure lets us claim either
      // way, and readers must not act on the visible file.
      throw new SyntheticAccountStoreError("store_write_unknown");
    }
    this.fsyncDirectory();
    this.removeFence();
  }

  private isFenced(): boolean {
    try {
      lstatSync(this.fencePath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw new SyntheticAccountStoreError("store_unavailable");
    }
  }

  /**
   * Create the durability fence before the rename and make it
   * durable before the rename can be. An already present fence is
   * a previous unknown write awaiting recovery; this write is the
   * recovery, so it proceeds and removes the fence only after its
   * own durable commit. The existing fence entry may itself not be
   * durable yet, if the write that created it failed at its
   * directory fsync, so resync the directory before the rename:
   * a repeated failure stops here with no rename, instead of
   * landing a visible record ahead of a durable fence.
   */
  private createFence(): void {
    let fd: number;
    try {
      fd = openSync(this.fencePath, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        this.fsyncDirectory();
        return;
      }
      throw new SyntheticAccountStoreError("store_write_failed");
    }
    try {
      writeFileSync(fd, "uncertain\n", "utf8");
      fsyncSync(fd);
    } catch {
      closeSync(fd);
      throw new SyntheticAccountStoreError("store_write_failed");
    }
    closeSync(fd);
    this.fsyncDirectory();
  }

  private removeFence(): void {
    try {
      unlinkSync(this.fencePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      // The commit is durable but the fence could not be cleared,
      // so the store still reads uncertain. Report unknown rather
      // than success; recovery clears it on a later write.
      throw new SyntheticAccountStoreError("store_write_unknown");
    }
  }

  private fsyncDirectory(): void {
    if (process.platform === "win32") return;
    let dirFd: number;
    try {
      dirFd = openSync(this.directory, "r");
    } catch {
      throw new SyntheticAccountStoreError("store_write_unknown");
    }
    try {
      fsyncSync(dirFd);
    } catch {
      throw new SyntheticAccountStoreError("store_write_unknown");
    } finally {
      closeSync(dirFd);
    }
  }

  private cleanupTempFiles(): void {
    let names: string[];
    try {
      names = readdirSync(this.directory);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.startsWith(TEMP_PREFIX)) continue;
      try {
        unlinkSync(join(this.directory, name));
      } catch {
        // A leftover temporary file is ignored by readers. Failing
        // to remove one must not block the actual update.
      }
    }
  }

  /**
   * Bounded process-shared lock. Exclusive create is the atomic
   * test-and-set; the file carries a random owner nonce so release
   * only ever removes this process's own lock. Waiters poll until
   * the deadline or cancellation, then fail closed. The lock is
   * never stolen: no timeout, age, PID or heartbeat check deletes
   * another owner's lock, so a killed owner leaves contention and
   * an uncertain pending operation rather than a second writer.
   */
  private async withLock<T>(
    signal: AbortSignal | undefined,
    work: () => Promise<T> | T,
  ): Promise<T> {
    this.ensureDirectory();
    const nonce = randomBytes(16).toString("base64url");
    // Monotonic bound: a delayed wake after the deadline must fail
    // closed before trying to acquire again, even if the lock was
    // removed while this waiter was asleep. The first attempt is
    // always allowed, so a zero timeout still tries once.
    const deadline = performance.now() + this.lockTimeoutMs;
    let contended = false;
    for (;;) {
      if (signal?.aborted) throw new SyntheticAccountStoreError("cancelled");
      if (contended && performance.now() >= deadline) {
        throw new SyntheticAccountStoreError("store_lock_contended");
      }
      let fd: number;
      try {
        fd = openSync(this.lockPath, "wx", 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw new SyntheticAccountStoreError("store_unavailable");
        }
        contended = true;
        const remaining = deadline - performance.now();
        if (remaining <= 0) {
          throw new SyntheticAccountStoreError("store_lock_contended");
        }
        await sleep(Math.min(LOCK_POLL_MS, Math.max(1, remaining)), signal);
        continue;
      }
      try {
        writeFileSync(fd, `${nonce}\n`, "utf8");
        fsyncSync(fd);
      } catch {
        closeSync(fd);
        try {
          unlinkSync(this.lockPath);
        } catch {
          // Nothing else can be done; later writers fail closed.
        }
        throw new SyntheticAccountStoreError("store_unavailable");
      }
      closeSync(fd);
      break;
    }
    try {
      return await work();
    } finally {
      this.releaseLock(nonce);
    }
  }

  private releaseLock(nonce: string): void {
    let current: string;
    try {
      current = readFileSync(this.lockPath, "utf8");
    } catch {
      return;
    }
    if (current !== `${nonce}\n`) return;
    try {
      unlinkSync(this.lockPath);
    } catch {
      // A lock that cannot be removed leaves later writers
      // contended and fail-closed, never double-writing.
    }
  }
}
