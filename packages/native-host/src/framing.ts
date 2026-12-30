import { MAX_FRAME_BYTES, ProtocolError } from "./protocol.ts";

// Chrome native messaging framing: 4-byte little-endian length prefix
// followed by UTF-8 JSON. Chrome allows far larger frames; this
// prototype imposes a much smaller bound in both directions.

export function encodeFrame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  if (body.length > MAX_FRAME_BYTES) {
    throw new ProtocolError("frame_too_large", "Outbound frame exceeds the prototype bound.");
  }
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

/** Ceiling on framed bytes handed to the sink but not yet flushed. */
export const MAX_QUEUED_OUTPUT_BYTES = 4 * MAX_FRAME_BYTES;

export interface FrameSink {
  write(chunk: Buffer, callback: (error?: Error | null) => void): boolean;
}

/**
 * Bounded outbound queue at the wire boundary. Each frame is already
 * size-bounded, but a peer that stops reading must not let queued
 * output grow without limit: once unflushed bytes would pass the
 * ceiling, writing fails closed with a ProtocolError instead of
 * queueing more. The caller treats that as fatal for the session, so
 * in-flight work surfaces as outcome_unknown at the peer, never as a
 * silently dropped terminal.
 */
export class BoundedFrameWriter {
  private readonly sink: FrameSink;
  private readonly maxQueuedBytes: number;
  private queuedBytes = 0;

  constructor(sink: FrameSink, maxQueuedBytes: number = MAX_QUEUED_OUTPUT_BYTES) {
    this.sink = sink;
    this.maxQueuedBytes = maxQueuedBytes;
  }

  get pendingBytes(): number {
    return this.queuedBytes;
  }

  write(message: unknown): void {
    const frame = encodeFrame(message);
    if (this.queuedBytes + frame.length > this.maxQueuedBytes) {
      throw new ProtocolError("output_queue_full", "Outbound queue exceeds the prototype bound.");
    }
    this.queuedBytes += frame.length;
    try {
      this.sink.write(frame, () => {
        this.queuedBytes -= frame.length;
      });
    } catch (error) {
      this.queuedBytes -= frame.length;
      throw error;
    }
  }
}

export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  /** Feed a chunk; returns every complete parsed JSON value it contained. */
  push(chunk: Buffer): unknown[] {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const messages: unknown[] = [];
    for (;;) {
      if (this.buffer.length < 4) return messages;
      const length = this.buffer.readUInt32LE(0);
      if (length < 2 || length > MAX_FRAME_BYTES) {
        throw new ProtocolError(
          "frame_too_large",
          "Inbound frame length is outside the prototype bound.",
        );
      }
      if (this.buffer.length < 4 + length) return messages;
      const body = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      let parsed: unknown;
      try {
        parsed = JSON.parse(body.toString("utf8")) as unknown;
      } catch {
        throw new ProtocolError("invalid_json", "Frame body is not valid JSON.");
      }
      messages.push(parsed);
    }
  }

  /** Call at EOF. A partial frame is a protocol failure, never a guess. */
  end(): void {
    if (this.buffer.length > 0) {
      throw new ProtocolError("truncated_frame", "Stream ended inside a frame.");
    }
  }
}
