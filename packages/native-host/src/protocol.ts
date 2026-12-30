// Strict, bounded protocol for the native token broker prototype.
// Slice 1 is synthetic only: no credentials, no provider calls, no
// persistence. Every field is validated at runtime and unknown fields
// are refused, so a caller can never supply a URL, endpoint, prompt,
// instructions or model through this boundary.

export const PROTOCOL_VERSION = 1;
export const HOST_VERSION = "0.1.0-prototype";
export const MAX_FRAME_BYTES = 65_536;
export const MAX_SEGMENTS = 32;
export const MAX_SEGMENT_CHARS = 2_000;
export const MAX_TOTAL_CHARS = 8_000;

const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;
// Canonical BCP 47 language[-script][-region] only, matching
// packages/protocol. The value is later interpolated into model
// instructions, so it must never carry instruction text.
const TARGET_LANGUAGE = /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|\d{3}))?$/;
const SEGMENT_ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface Segment {
  id: string;
  text: string;
}

export type HostRequest =
  | {
      v: 1;
      id: string;
      op: "hello";
      client: "glotterfly-extension" | "glotterfly-fixture";
      protocol: number;
    }
  | { v: 1; id: string; op: "status" }
  | { v: 1; id: string; op: "translate"; targetLanguage: string; segments: Segment[] }
  | { v: 1; id: string; op: "translate.cancel"; targetId: string }
  | { v: 1; id: string; op: "auth.start" }
  | { v: 1; id: string; op: "auth.cancel" }
  // Synthetic account store slice only. The shipped entrypoint has
  // no store, so this fails before start there; no field can name an
  // account, client, subject or credential.
  | { v: 1; id: string; op: "auth.refresh" }
  | { v: 1; id: string; op: "logout" };

// "failed" is a definitive failure after work started (for example a
// malformed auth callback). It is distinct from failed_before_start,
// where nothing was attempted, and from outcome_unknown, where a side
// effect may or may not have happened and is never retried silently.
export type TerminalState =
  "completed" | "cancelled" | "failed" | "failed_before_start" | "outcome_unknown";

export type HostMessage =
  | { v: 1; id: string; event: "result"; terminal: "completed"; [key: string]: unknown }
  | { v: 1; id: string; event: "chunk"; seq: number; segments: Segment[] }
  | {
      v: 1;
      id: string;
      event: "error";
      terminal: Exclude<TerminalState, "completed">;
      code: string;
      message: string;
    };

export class ProtocolError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(record: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      // Fixed small text. Never reflect the field name: an in-bound
      // request can carry a near-frame-size key, and echoing it would
      // push the error frame past the outbound bound.
      throw new ProtocolError("unexpected_field", "Unexpected field.");
    }
  }
}

function requestId(value: unknown): string {
  if (typeof value !== "string" || !REQUEST_ID.test(value)) {
    throw new ProtocolError("invalid_request_id", "Request id must be 1-64 word characters.");
  }
  return value;
}

function parseSegments(value: unknown): Segment[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_SEGMENTS) {
    throw new ProtocolError("invalid_segments", "Segments must be 1-32 items.");
  }
  const seen = new Set<string>();
  let total = 0;
  const segments: Segment[] = [];
  for (const item of value) {
    if (!isRecord(item)) throw new ProtocolError("invalid_segments", "Segment must be an object.");
    exactKeys(item, ["id", "text"]);
    const { id, text } = item;
    if (typeof id !== "string" || !SEGMENT_ID.test(id) || seen.has(id)) {
      throw new ProtocolError("invalid_segments", "Segment ids must be unique word characters.");
    }
    if (typeof text !== "string" || text.length < 1 || text.length > MAX_SEGMENT_CHARS) {
      throw new ProtocolError("invalid_segments", "Segment text must be 1-2000 characters.");
    }
    seen.add(id);
    total += text.length;
    segments.push({ id, text });
  }
  if (total > MAX_TOTAL_CHARS) {
    throw new ProtocolError(
      "invalid_segments",
      "Segment text total must be at most 8000 characters.",
    );
  }
  return segments;
}

export function parseHostRequest(input: unknown): HostRequest {
  if (!isRecord(input))
    throw new ProtocolError("invalid_request", "Request must be a JSON object.");
  if (input["v"] !== PROTOCOL_VERSION) {
    throw new ProtocolError("version_mismatch", "Unsupported protocol version.");
  }
  const id = requestId(input["id"]);
  const op = input["op"];
  switch (op) {
    case "hello": {
      exactKeys(input, ["v", "id", "op", "client", "protocol"]);
      const client = input["client"];
      if (client !== "glotterfly-extension" && client !== "glotterfly-fixture") {
        throw new ProtocolError("invalid_client", "Unknown client.");
      }
      const protocol = input["protocol"];
      if (typeof protocol !== "number" || !Number.isInteger(protocol) || protocol < 0) {
        throw new ProtocolError("version_mismatch", "Protocol must be a non-negative integer.");
      }
      return { v: 1, id, op, client, protocol };
    }
    case "status":
    case "auth.start":
    case "auth.cancel":
    case "auth.refresh":
    case "logout":
      exactKeys(input, ["v", "id", "op"]);
      return { v: 1, id, op };
    case "translate": {
      exactKeys(input, ["v", "id", "op", "targetLanguage", "segments"]);
      const targetLanguage = input["targetLanguage"];
      if (typeof targetLanguage !== "string" || !TARGET_LANGUAGE.test(targetLanguage)) {
        throw new ProtocolError(
          "invalid_target_language",
          "Target language must be canonical BCP 47.",
        );
      }
      return { v: 1, id, op, targetLanguage, segments: parseSegments(input["segments"]) };
    }
    case "translate.cancel": {
      exactKeys(input, ["v", "id", "op", "targetId"]);
      return { v: 1, id, op, targetId: requestId(input["targetId"]) };
    }
    default:
      throw new ProtocolError("unknown_operation", "Unknown operation.");
  }
}

/** Best-effort id extraction so a malformed request still gets one terminal error. */
export function extractRequestId(input: unknown): string {
  if (isRecord(input) && typeof input["id"] === "string" && REQUEST_ID.test(input["id"])) {
    return input["id"];
  }
  return "unknown";
}
