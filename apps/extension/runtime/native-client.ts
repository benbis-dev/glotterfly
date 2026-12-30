// Synthetic native companion client. This module is only constructed
// when the built manifest carries the nativeMessaging permission,
// which only the explicitly opted-in synthetic variant requests.
// The host name is fixed in code; no caller can supply a host, URL,
// endpoint, model or credential through this boundary.

export const SYNTHETIC_NATIVE_HOST = "dev.benbis.glotterfly.prototype";
export const MAX_SYNTHETIC_SEGMENTS = 32;
export const MAX_SYNTHETIC_SEGMENT_CHARS = 2_000;
export const MAX_SYNTHETIC_TOTAL_CHARS = 8_000;

export interface SyntheticSegment {
  id: string;
  text: string;
}

export interface NativePort {
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: { addListener(listener: (message: unknown) => void): void };
  onDisconnect: { addListener(listener: () => void): void };
}

export class SyntheticNativeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "SyntheticNativeError";
    this.code = code;
  }
}

const SEGMENT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const TARGET_LANGUAGE = /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|\d{3}))?$/;
const CAPABILITY = /^[a-z][a-z-]{0,31}$/;
const HOST_VERSION = /^[A-Za-z0-9][A-Za-z0-9.-]{0,31}$/;
const ERROR_CODE = /^[a-z][a-z_]{0,63}$/;
const TERMINALS = new Set(["failed_before_start", "cancelled", "outcome_unknown", "completed"]);

interface HostRaw {
  v?: unknown;
  id?: unknown;
  event?: unknown;
  terminal?: unknown;
  protocol?: unknown;
  hostVersion?: unknown;
  capabilities?: unknown;
  signedIn?: unknown;
  generation?: unknown;
  seq?: unknown;
  segments?: unknown;
  segmentCount?: unknown;
  code?: unknown;
  message?: unknown;
  [key: string]: unknown;
}

function isRecord(value: unknown): value is HostRaw {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Closed schema: a host message must carry exactly the fields its
// shape defines. An unknown extra field is a malformed message, not
// something to silently ignore, because the host is untrusted input.
function hasExactKeys(record: HostRaw, keys: readonly string[]): boolean {
  const actual = Object.keys(record);
  return actual.length === keys.length && keys.every((key) => key in record);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

export function validateSyntheticSegments(
  segments: readonly SyntheticSegment[],
): SyntheticSegment[] {
  if (segments.length < 1 || segments.length > MAX_SYNTHETIC_SEGMENTS) {
    throw new SyntheticNativeError("invalid_segments", "Segments must be 1-32 items.");
  }
  const seen = new Set<string>();
  let total = 0;
  for (const segment of segments) {
    if (!SEGMENT_ID.test(segment.id) || seen.has(segment.id)) {
      throw new SyntheticNativeError("invalid_segments", "Segment ids must be unique.");
    }
    if (segment.text.length < 1 || segment.text.length > MAX_SYNTHETIC_SEGMENT_CHARS) {
      throw new SyntheticNativeError("invalid_segments", "Segment text is out of bounds.");
    }
    seen.add(segment.id);
    total += segment.text.length;
  }
  if (total > MAX_SYNTHETIC_TOTAL_CHARS) {
    throw new SyntheticNativeError("invalid_segments", "Segment text total is out of bounds.");
  }
  return segments.map((segment) => ({ id: segment.id, text: segment.text }));
}

/**
 * One user-initiated fake translation over a fresh native port.
 * The port has an explicit phase: awaiting-hello accepts only the
 * hello terminal, and exactly one translate is sent, only on the
 * transition to awaiting-result. A duplicate hello, a result or
 * chunk for the predictable translate id before hello completes, or
 * any message outside the closed schema fails the request closed
 * and disconnects; nothing is replayed or resent. Host output is
 * untrusted and validated field by field: exact request id, chunk
 * sequence, segment ids drawn only from the request, no duplicates,
 * bounded text, and exactly the full requested set before the
 * terminal result is accepted. Disconnect or timeout is
 * outcome_unknown. Aborting the signal cancels only this request:
 * the port is disconnected, late host messages are ignored, and a
 * retry is a new user action on a new port.
 */
export function createSyntheticNativeTranslator(options: {
  connectNative: (hostName: string) => NativePort;
  nextId?: () => string;
  timeoutMs?: number;
}): (request: {
  targetLanguage: string;
  segments: readonly SyntheticSegment[];
  signal?: AbortSignal;
}) => Promise<SyntheticSegment[]> {
  let counter = 0;
  const nextId = options.nextId ?? (() => `synthetic-${String(++counter)}`);
  const timeoutMs = options.timeoutMs ?? 15_000;
  let busy = false;

  return async ({ targetLanguage, segments: rawSegments, signal }) => {
    if (!TARGET_LANGUAGE.test(targetLanguage)) {
      throw new SyntheticNativeError(
        "invalid_target_language",
        "Target language must be canonical BCP 47.",
      );
    }
    const segments = validateSyntheticSegments(rawSegments);
    if (signal?.aborted) {
      throw new SyntheticNativeError("cancelled", "Synthetic translation was cancelled.");
    }
    if (busy) {
      throw new SyntheticNativeError("busy", "A synthetic translation is already running.");
    }
    busy = true;
    const helloId = nextId();
    const translateId = nextId();
    const wanted = new Set(segments.map((segment) => segment.id));
    const received = new Map<string, string>();
    let expectedSeq = 0;
    let port: NativePort | undefined;

    try {
      return await new Promise<SyntheticSegment[]>((resolve, reject) => {
        let settled = false;
        let phase: "awaiting-hello" | "awaiting-result" = "awaiting-hello";
        let helloGeneration: number | undefined;
        const onAbort = (): void => {
          fail("cancelled", "Synthetic translation was cancelled; nothing was resent.");
        };
        const finish = (settle: () => void): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          try {
            port?.disconnect();
          } catch {
            // The outcome is already decided; a disconnect failure
            // must not replace it.
          }
          settle();
        };
        const fail = (code: string, message: string): void => {
          finish(() => {
            reject(new SyntheticNativeError(code, message));
          });
        };
        const malformed = (): void => {
          fail("invalid_host_message", "Native companion sent a malformed message.");
        };
        const timer = setTimeout(() => {
          fail("outcome_unknown", "Native companion did not answer in time; nothing was resent.");
        }, timeoutMs);
        signal?.addEventListener("abort", onAbort, { once: true });

        // Validates the shared error shape. Returns true when the
        // message was an error event, handled either as a well-formed
        // terminal for the id this phase waits on or as malformed.
        const acceptError = (raw: HostRaw, expectedId: string): boolean => {
          if (raw.event !== "error") return false;
          if (
            raw.id !== expectedId ||
            !hasExactKeys(raw, ["v", "id", "event", "terminal", "code", "message"]) ||
            typeof raw.terminal !== "string" ||
            !TERMINALS.has(raw.terminal) ||
            raw.terminal === "completed" ||
            typeof raw.code !== "string" ||
            !ERROR_CODE.test(raw.code) ||
            typeof raw.message !== "string" ||
            raw.message.length < 1 ||
            raw.message.length > 200
          ) {
            malformed();
            return true;
          }
          fail(
            raw.terminal === "failed_before_start"
              ? "failed_before_start"
              : raw.terminal === "cancelled"
                ? "cancelled"
                : "outcome_unknown",
            "Native companion did not complete the translation.",
          );
          return true;
        };

        try {
          port = options.connectNative(SYNTHETIC_NATIVE_HOST);
        } catch {
          fail("failed_before_start", "Native companion could not be started.");
          return;
        }
        port.onDisconnect.addListener(() => {
          fail("outcome_unknown", "Native companion disconnected; nothing was resent.");
        });
        port.onMessage.addListener((raw) => {
          if (settled) return;
          if (!isRecord(raw) || raw.v !== 1 || typeof raw.id !== "string") {
            malformed();
            return;
          }

          if (phase === "awaiting-hello") {
            // Only the hello terminal may arrive now. Anything for
            // the translate id, however well formed, is early: the
            // translate request has not been sent yet.
            if (acceptError(raw, helloId)) return;
            if (
              raw.id !== helloId ||
              raw.event !== "result" ||
              !hasExactKeys(raw, [
                "v",
                "id",
                "event",
                "terminal",
                "protocol",
                "hostVersion",
                "capabilities",
                "signedIn",
                "generation",
              ]) ||
              typeof raw.hostVersion !== "string" ||
              !HOST_VERSION.test(raw.hostVersion) ||
              !Array.isArray(raw.capabilities) ||
              raw.capabilities.length > 8 ||
              !raw.capabilities.every(
                (capability) => typeof capability === "string" && CAPABILITY.test(capability),
              ) ||
              new Set(raw.capabilities).size !== raw.capabilities.length ||
              typeof raw.signedIn !== "boolean" ||
              !isNonNegativeInteger(raw.generation)
            ) {
              malformed();
              return;
            }
            if (
              raw.terminal !== "completed" ||
              raw.protocol !== 1 ||
              !raw.capabilities.includes("fake-translate") ||
              // This slice is token-free. A host claiming a signed-in
              // session is not the fake companion this client may
              // send page text to.
              raw.signedIn
            ) {
              fail("failed_before_start", "Native companion handshake failed.");
              return;
            }
            helloGeneration = raw.generation;
            // The single legitimate translate send. The phase flips
            // before posting so a duplicate hello can never send a
            // second copy, even re-entrantly.
            phase = "awaiting-result";
            try {
              port?.postMessage({
                v: 1,
                id: translateId,
                op: "translate",
                targetLanguage,
                segments,
              });
            } catch {
              fail("outcome_unknown", "Native companion request could not be sent.");
            }
            return;
          }

          // awaiting-result: only the translate id may answer now.
          // A duplicate hello lands here and fails closed.
          if (acceptError(raw, translateId)) return;
          if (raw.id !== translateId) {
            malformed();
            return;
          }
          if (raw.event === "chunk") {
            if (
              !hasExactKeys(raw, ["v", "id", "event", "seq", "segments"]) ||
              raw.seq !== expectedSeq ||
              !Array.isArray(raw.segments) ||
              raw.segments.length < 1 ||
              raw.segments.length > segments.length
            ) {
              malformed();
              return;
            }
            // Validate the whole chunk before recording any of it.
            const chunk: SyntheticSegment[] = [];
            const chunkIds = new Set<string>();
            for (const item of raw.segments) {
              if (
                !isRecord(item) ||
                !hasExactKeys(item, ["id", "text"]) ||
                typeof item.id !== "string" ||
                typeof item.text !== "string" ||
                !wanted.has(item.id) ||
                received.has(item.id) ||
                chunkIds.has(item.id) ||
                item.text.length < 1 ||
                item.text.length > MAX_SYNTHETIC_SEGMENT_CHARS + 16
              ) {
                malformed();
                return;
              }
              chunkIds.add(item.id);
              chunk.push({ id: item.id, text: item.text });
            }
            expectedSeq += 1;
            for (const item of chunk) received.set(item.id, item.text);
            return;
          }
          if (raw.event === "result") {
            if (
              !hasExactKeys(raw, ["v", "id", "event", "terminal", "segmentCount", "generation"]) ||
              !isNonNegativeInteger(raw.segmentCount) ||
              !isNonNegativeInteger(raw.generation)
            ) {
              malformed();
              return;
            }
            if (
              raw.terminal !== "completed" ||
              raw.segmentCount !== segments.length ||
              raw.generation !== helloGeneration ||
              received.size !== segments.length
            ) {
              fail("invalid_host_message", "Native companion result is incomplete.");
              return;
            }
            finish(() => {
              resolve(
                segments.map((segment) => ({
                  id: segment.id,
                  text: received.get(segment.id) ?? "",
                })),
              );
            });
            return;
          }
          malformed();
        });
        try {
          port.postMessage({
            v: 1,
            id: helloId,
            op: "hello",
            client: "glotterfly-extension",
            protocol: 1,
          });
        } catch {
          fail("failed_before_start", "Native companion handshake could not be sent.");
        }
      });
    } finally {
      busy = false;
    }
  };
}
