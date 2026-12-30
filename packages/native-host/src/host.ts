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

const MAX_REMEMBERED_IDS = 128;

/**
 * One host session, meaning one connectNative port. Chrome starts one
 * host process per port, so disconnect is the normal case: dispose()
 * cancels in-flight work and nothing is ever resent automatically.
 * Reconnect is for hello and status only; retrying translation or
 * sign-in needs explicit user action in a later slice.
 *
 * Synthetic only. There is no account, no credential and no provider
 * call. The generation counter models the account-switch and logout
 * invalidation a real broker needs; cross-process single ownership
 * (a Windows named mutex or equivalent) is required before any real
 * credential exists and is deliberately not faked here.
 */
export class NativeHostSession {
  private readonly emit: (message: HostMessage) => void;
  private readonly segmentDelayMs: number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private greeted = false;
  private disposed = false;
  private generation = 0;
  private readonly seenIds = new Set<string>();
  private readonly completedIds = new Set<string>();
  private inFlight: { id: string; controller: AbortController } | null = null;

  constructor(emit: (message: HostMessage) => void, options: HostOptions = {}) {
    this.emit = emit;
    this.segmentDelayMs = options.segmentDelayMs ?? 25;
    this.sleep = options.sleep ?? defaultSleep;
  }

  private remember(set: Set<string>, id: string): void {
    set.add(id);
    if (set.size > MAX_REMEMBERED_IDS) {
      const oldest: string | undefined = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
  }

  private fail(id: string, code: string, message: string): void {
    this.remember(this.completedIds, id);
    this.emit({ v: 1, id, event: "error", terminal: "failed_before_start", code, message });
  }

  private complete(id: string, fields: Record<string, unknown>): void {
    this.remember(this.completedIds, id);
    this.emit({ v: 1, id, event: "result", terminal: "completed", ...fields });
  }

  /** Handle one parsed JSON value from the wire. Never throws. */
  async handle(input: unknown): Promise<void> {
    if (this.disposed) return;
    let request;
    try {
      request = parseHostRequest(input);
    } catch (error) {
      const id = extractRequestId(input);
      if (error instanceof ProtocolError) {
        this.fail(id, error.code, error.message);
      } else {
        this.fail(id, "invalid_request", "Request could not be parsed.");
      }
      return;
    }
    if (this.seenIds.has(request.id)) {
      // A duplicate id gets its own terminal error under that id; the
      // original request keeps its exactly-one terminal state.
      this.emit({
        v: 1,
        id: request.id,
        event: "error",
        terminal: "failed_before_start",
        code: "duplicate_request_id",
        message: "Request id was already used in this session.",
      });
      return;
    }
    this.remember(this.seenIds, request.id);

    if (request.op === "hello") {
      if (request.protocol !== PROTOCOL_VERSION) {
        this.fail(request.id, "version_mismatch", "Host protocol version does not match.");
        return;
      }
      this.greeted = true;
      this.complete(request.id, {
        protocol: PROTOCOL_VERSION,
        hostVersion: HOST_VERSION,
        capabilities: ["fake-translate"],
        signedIn: false,
        generation: this.generation,
      });
      return;
    }
    if (!this.greeted) {
      this.fail(request.id, "hello_required", "Send hello before any other operation.");
      return;
    }

    switch (request.op) {
      case "status":
        this.complete(request.id, { signedIn: false, generation: this.generation });
        return;
      case "auth.start":
      case "auth.cancel":
        // Reserved shapes only. A real broker constructs and opens the
        // authorization URL itself; the full URL never returns over IPC.
        this.fail(request.id, "auth_unavailable", "Sign-in is not available in this prototype.");
        return;
      case "logout":
        this.generation += 1;
        this.inFlight?.controller.abort();
        this.complete(request.id, { signedIn: false, generation: this.generation });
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
          this.remember(this.completedIds, id);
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
      this.remember(this.completedIds, id);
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
    this.inFlight?.controller.abort();
    this.inFlight = null;
  }
}
