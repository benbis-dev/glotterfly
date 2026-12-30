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

interface HostRaw {
  v?: unknown;
  id?: unknown;
  event?: unknown;
  terminal?: unknown;
  protocol?: unknown;
  capabilities?: unknown;
  seq?: unknown;
  segments?: unknown;
  text?: unknown;
}

function isRecord(value: unknown): value is HostRaw {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
 * Hello must complete before translate is sent. Host output is
 * untrusted and validated field by field: exact request id, chunk
 * sequence, segment ids drawn only from the request, no duplicates,
 * bounded text, and exactly the full requested set before the
 * terminal result is accepted. Disconnect or timeout is
 * outcome_unknown and is never resent; retry is a new user action.
 */
export function createSyntheticNativeTranslator(options: {
  connectNative: (hostName: string) => NativePort;
  nextId?: () => string;
  timeoutMs?: number;
}): (request: {
  targetLanguage: string;
  segments: readonly SyntheticSegment[];
}) => Promise<SyntheticSegment[]> {
  let counter = 0;
  const nextId = options.nextId ?? (() => `synthetic-${String(++counter)}`);
  const timeoutMs = options.timeoutMs ?? 15_000;
  let busy = false;

  return async ({ targetLanguage, segments: rawSegments }) => {
    if (!TARGET_LANGUAGE.test(targetLanguage)) {
      throw new SyntheticNativeError(
        "invalid_target_language",
        "Target language must be canonical BCP 47.",
      );
    }
    const segments = validateSyntheticSegments(rawSegments);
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
        const finish = (settle: () => void): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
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
        const timer = setTimeout(() => {
          fail("outcome_unknown", "Native companion did not answer in time; nothing was resent.");
        }, timeoutMs);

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
            fail("invalid_host_message", "Native companion sent a malformed message.");
            return;
          }
          if (raw.id === helloId) {
            if (
              raw.event !== "result" ||
              raw.terminal !== "completed" ||
              raw.protocol !== 1 ||
              !Array.isArray(raw.capabilities) ||
              !raw.capabilities.includes("fake-translate")
            ) {
              fail("failed_before_start", "Native companion handshake failed.");
              return;
            }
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
          if (raw.id !== translateId) {
            fail("invalid_host_message", "Native companion answered an unknown request.");
            return;
          }
          if (raw.event === "chunk") {
            if (raw.seq !== expectedSeq || !Array.isArray(raw.segments)) {
              fail("invalid_host_message", "Native companion chunk is out of sequence.");
              return;
            }
            expectedSeq += 1;
            for (const item of raw.segments) {
              if (
                !isRecord(item) ||
                typeof item.id !== "string" ||
                typeof item.text !== "string" ||
                !wanted.has(item.id) ||
                received.has(item.id) ||
                item.text.length < 1 ||
                item.text.length > MAX_SYNTHETIC_SEGMENT_CHARS + 16
              ) {
                fail("invalid_host_message", "Native companion segment is invalid.");
                return;
              }
              received.set(item.id, item.text);
            }
            return;
          }
          if (raw.event === "result" && raw.terminal === "completed") {
            if (received.size !== segments.length) {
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
          if (raw.event === "error" && typeof raw.terminal === "string") {
            const terminal = raw.terminal;
            fail(
              terminal === "failed_before_start" ? "failed_before_start" : "outcome_unknown",
              "Native companion did not complete the translation.",
            );
            return;
          }
          fail("invalid_host_message", "Native companion sent a malformed message.");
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
