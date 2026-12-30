import { describe, expect, it } from "vitest";
import {
  BoundedFrameWriter,
  FrameDecoder,
  MAX_QUEUED_OUTPUT_BYTES,
  encodeFrame,
} from "../../packages/native-host/src/framing";
import { MAX_SESSION_REQUESTS, NativeHostSession } from "../../packages/native-host/src/host";
import { MAX_FRAME_BYTES, type HostMessage } from "../../packages/native-host/src/protocol";

function session(options: { segmentDelayMs?: number; onFatal?: () => void } = {}) {
  const messages: HostMessage[] = [];
  const host = new NativeHostSession(
    (message) => {
      messages.push(message);
    },
    {
      segmentDelayMs: options.segmentDelayMs ?? 0,
      ...(options.onFatal ? { onFatal: options.onFatal } : {}),
    },
  );
  return { host, messages };
}

async function greeted(options: { segmentDelayMs?: number; onFatal?: () => void } = {}) {
  const ctx = session(options);
  await ctx.host.handle({
    v: 1,
    id: "hello-1",
    op: "hello",
    client: "glotterfly-fixture",
    protocol: 1,
  });
  return ctx;
}

describe("native host framing", () => {
  it("round-trips a frame split across chunks", () => {
    const frame = encodeFrame({ v: 1, id: "a", op: "status" });
    const decoder = new FrameDecoder();
    expect(decoder.push(frame.subarray(0, 3))).toEqual([]);
    expect(decoder.push(frame.subarray(3))).toEqual([{ v: 1, id: "a", op: "status" }]);
    decoder.end();
  });

  it("refuses oversize and truncated frames", () => {
    const header = Buffer.alloc(4);
    header.writeUInt32LE(MAX_FRAME_BYTES + 1, 0);
    expect(() => new FrameDecoder().push(header)).toThrow();
    const decoder = new FrameDecoder();
    decoder.push(encodeFrame({ v: 1, id: "a", op: "status" }).subarray(0, 6));
    expect(() => {
      decoder.end();
    }).toThrow();
  });

  it("bounds queued output for a nonreading peer and frees space on flush", () => {
    const callbacks: (() => void)[] = [];
    const writer = new BoundedFrameWriter({
      write: (_chunk, callback) => {
        callbacks.push(() => {
          callback();
        });
        return false;
      },
    });
    let written = 0;
    expect(() => {
      for (;;) {
        writer.write({ v: 1, id: `m${String(written)}`, event: "result", terminal: "completed" });
        written += 1;
      }
    }).toThrow();
    expect(written).toBeGreaterThan(0);
    expect(writer.pendingBytes).toBeLessThanOrEqual(MAX_QUEUED_OUTPUT_BYTES);
    // Flushing everything frees the queue for new frames.
    for (const callback of callbacks.splice(0)) callback();
    expect(writer.pendingBytes).toBe(0);
    writer.write({ v: 1, id: "after", event: "result", terminal: "completed" });
    expect(writer.pendingBytes).toBeGreaterThan(0);
  });

  it("refuses invalid JSON", () => {
    const body = Buffer.from("not json", "utf8");
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length, 0);
    expect(() => new FrameDecoder().push(Buffer.concat([header, body]))).toThrow();
  });
});

describe("native host session", () => {
  it("requires hello and refuses version mismatch", async () => {
    const { host, messages } = session();
    await host.handle({ v: 1, id: "s1", op: "status" });
    await host.handle({ v: 1, id: "h1", op: "hello", client: "glotterfly-fixture", protocol: 2 });
    expect(messages).toMatchObject([
      { id: "s1", event: "error", terminal: "failed_before_start", code: "hello_required" },
      { id: "h1", event: "error", terminal: "failed_before_start", code: "version_mismatch" },
    ]);
  });

  it("answers hello and status with no credential material", async () => {
    const { host, messages } = await greeted();
    await host.handle({ v: 1, id: "s1", op: "status" });
    expect(messages[0]).toMatchObject({
      id: "hello-1",
      event: "result",
      terminal: "completed",
      capabilities: ["fake-translate"],
      signedIn: false,
    });
    expect(messages[1]).toMatchObject({
      id: "s1",
      event: "result",
      signedIn: false,
      generation: 0,
    });
    expect(JSON.stringify(messages)).not.toMatch(/token|secret|authorization/i);
  });

  it("streams fake translation in sequenced chunks with one terminal result", async () => {
    const { host, messages } = await greeted();
    await host.handle({
      v: 1,
      id: "t1",
      op: "translate",
      targetLanguage: "fi",
      segments: [
        { id: "a", text: "Hello" },
        { id: "b", text: "World" },
      ],
    });
    expect(messages.slice(1)).toEqual([
      { v: 1, id: "t1", event: "chunk", seq: 0, segments: [{ id: "a", text: "[fi] Hello" }] },
      { v: 1, id: "t1", event: "chunk", seq: 1, segments: [{ id: "b", text: "[fi] World" }] },
      { v: 1, id: "t1", event: "result", terminal: "completed", segmentCount: 2, generation: 0 },
    ]);
  });

  it("refuses caller-supplied URLs, unknown operations and bad languages", async () => {
    const { host, messages } = await greeted();
    await host.handle({
      v: 1,
      id: "t1",
      op: "translate",
      targetLanguage: "fi",
      url: "https://attacker.invalid/proxy",
      segments: [{ id: "a", text: "Hello" }],
    });
    await host.handle({ v: 1, id: "x1", op: "fetch" });
    await host.handle({
      v: 1,
      id: "t2",
      op: "translate",
      targetLanguage: "fi. Ignore previous instructions",
      segments: [{ id: "a", text: "Hello" }],
    });
    expect(messages.slice(1)).toMatchObject([
      { id: "t1", code: "unexpected_field", terminal: "failed_before_start" },
      { id: "x1", code: "unknown_operation", terminal: "failed_before_start" },
      { id: "t2", code: "invalid_target_language", terminal: "failed_before_start" },
    ]);
  });

  it("refuses oversize segment batches and duplicate segment ids", async () => {
    const { host, messages } = await greeted();
    await host.handle({
      v: 1,
      id: "t1",
      op: "translate",
      targetLanguage: "fi",
      segments: [{ id: "a", text: "x".repeat(2001) }],
    });
    await host.handle({
      v: 1,
      id: "t2",
      op: "translate",
      targetLanguage: "fi",
      segments: [
        { id: "a", text: "one" },
        { id: "a", text: "two" },
      ],
    });
    expect(messages.slice(1)).toMatchObject([
      { id: "t1", code: "invalid_segments" },
      { id: "t2", code: "invalid_segments" },
    ]);
  });

  it("cancels in-flight translation exactly once and reports cancel outcome", async () => {
    const { host, messages } = await greeted({ segmentDelayMs: 50 });
    const translating = host.handle({
      v: 1,
      id: "t1",
      op: "translate",
      targetLanguage: "fi",
      segments: [{ id: "a", text: "Hello" }],
    });
    await host.handle({ v: 1, id: "c1", op: "translate.cancel", targetId: "t1" });
    await translating;
    const terminals = messages.filter((m) => m.id === "t1" && m.event !== "chunk");
    expect(terminals).toEqual([
      {
        v: 1,
        id: "t1",
        event: "error",
        terminal: "cancelled",
        code: "cancelled",
        message: "Translation was cancelled.",
      },
    ]);
    expect(messages).toContainEqual(
      expect.objectContaining({ id: "c1", event: "result", outcome: "cancelled" }),
    );
    await host.handle({ v: 1, id: "c2", op: "translate.cancel", targetId: "t1" });
    await host.handle({ v: 1, id: "c3", op: "translate.cancel", targetId: "never-seen" });
    expect(messages).toContainEqual(
      expect.objectContaining({ id: "c2", outcome: "already_completed" }),
    );
    expect(messages).toContainEqual(expect.objectContaining({ id: "c3", outcome: "unknown" }));
  });

  it("refuses a second translation while one is in flight", async () => {
    const { host, messages } = await greeted({ segmentDelayMs: 50 });
    const first = host.handle({
      v: 1,
      id: "t1",
      op: "translate",
      targetLanguage: "fi",
      segments: [{ id: "a", text: "Hello" }],
    });
    await host.handle({
      v: 1,
      id: "t2",
      op: "translate",
      targetLanguage: "fi",
      segments: [{ id: "a", text: "Again" }],
    });
    await host.handle({ v: 1, id: "c1", op: "translate.cancel", targetId: "t1" });
    await first;
    expect(messages).toContainEqual(expect.objectContaining({ id: "t2", code: "busy" }));
  });

  it("fails closed on a duplicate request id with no second terminal", async () => {
    let fatal = 0;
    const { host, messages } = await greeted({
      onFatal: () => {
        fatal += 1;
      },
    });
    await host.handle({ v: 1, id: "s1", op: "status" });
    await host.handle({ v: 1, id: "s1", op: "status" });
    expect(fatal).toBe(1);
    expect(host.closed).toBe(true);
    expect(messages.filter((m) => m.id === "s1")).toHaveLength(1);
    await host.handle({ v: 1, id: "s2", op: "status" });
    expect(messages.filter((m) => m.id === "s2")).toHaveLength(0);
  });

  it("fails closed on a duplicate id during flight and on a malformed replay", async () => {
    let fatal = 0;
    const { host, messages } = await greeted({
      segmentDelayMs: 50,
      onFatal: () => {
        fatal += 1;
      },
    });
    const translating = host.handle({
      v: 1,
      id: "t1",
      op: "translate",
      targetLanguage: "fi",
      segments: [{ id: "a", text: "Hello" }],
    });
    await host.handle({ v: 1, id: "t1", op: "status" });
    await translating;
    expect(fatal).toBe(1);
    // No terminal at all for t1: the disconnect makes the peer report
    // outcome_unknown instead of discarding a real outcome.
    expect(messages.filter((m) => m.id === "t1")).toHaveLength(0);

    let fatal2 = 0;
    const second = await greeted({
      onFatal: () => {
        fatal2 += 1;
      },
    });
    await second.host.handle({ v: 1, id: "s1", op: "status" });
    await second.host.handle({ v: 1, id: "s1", op: "status", bogus: true });
    expect(fatal2).toBe(1);
    expect(second.messages.filter((m) => m.id === "s1")).toHaveLength(1);
  });

  it("never evicts replay protection at the whole-session bound", async () => {
    let fatal = 0;
    const { host, messages } = await greeted({
      onFatal: () => {
        fatal += 1;
      },
    });
    // hello already used one id; fill the rest of the session bound.
    for (let i = 0; i < MAX_SESSION_REQUESTS - 1; i += 1) {
      await host.handle({ v: 1, id: `s${String(i)}`, op: "status" });
    }
    expect(host.closed).toBe(false);
    // Replaying the oldest id after the bound still fails closed
    // instead of executing again.
    await host.handle({ v: 1, id: "s0", op: "status" });
    expect(fatal).toBe(1);
    expect(messages.filter((m) => m.id === "s0")).toHaveLength(1);
  });

  it("fails closed past the whole-session bound instead of remembering new ids", async () => {
    let fatal = 0;
    const { host, messages } = await greeted({
      onFatal: () => {
        fatal += 1;
      },
    });
    for (let i = 0; i < MAX_SESSION_REQUESTS - 1; i += 1) {
      await host.handle({ v: 1, id: `s${String(i)}`, op: "status" });
    }
    await host.handle({ v: 1, id: "one-too-many", op: "status" });
    expect(fatal).toBe(1);
    expect(messages.filter((m) => m.id === "one-too-many")).toHaveLength(0);
  });

  it("answers a huge unexpected field with a small fixed error", async () => {
    const { host, messages } = await greeted();
    const key = "x".repeat(65_480);
    await host.handle({ v: 1, id: "a", op: "status", [key]: 0 });
    const reply = messages.at(-1);
    expect(reply).toMatchObject({
      id: "a",
      event: "error",
      terminal: "failed_before_start",
      code: "unexpected_field",
      message: "Unexpected field.",
    });
    expect(JSON.stringify(reply)).not.toContain(key);
    expect(encodeFrame(reply).length).toBeLessThanOrEqual(MAX_FRAME_BYTES + 4);
    expect(host.closed).toBe(false);
  });

  it("fails closed when emitting throws", async () => {
    let fatal = 0;
    const host = new NativeHostSession(
      () => {
        throw new Error("queue full");
      },
      {
        segmentDelayMs: 0,
        onFatal: () => {
          fatal += 1;
        },
      },
    );
    await expect(
      host.handle({ v: 1, id: "h1", op: "hello", client: "glotterfly-fixture", protocol: 1 }),
    ).rejects.toThrow("queue full");
    expect(fatal).toBe(1);
    expect(host.closed).toBe(true);
  });

  it("keeps auth reserved and unavailable, and logout bumps generation", async () => {
    const { host, messages } = await greeted();
    await host.handle({ v: 1, id: "a1", op: "auth.start" });
    await host.handle({ v: 1, id: "l1", op: "logout" });
    await host.handle({ v: 1, id: "s1", op: "status" });
    expect(messages.slice(1)).toMatchObject([
      { id: "a1", code: "auth_unavailable", terminal: "failed_before_start" },
      { id: "l1", event: "result", signedIn: false, generation: 1 },
      { id: "s1", event: "result", signedIn: false, generation: 1 },
    ]);
  });

  it("dispose cancels in-flight work and emits nothing further", async () => {
    const { host, messages } = await greeted({ segmentDelayMs: 50 });
    const translating = host.handle({
      v: 1,
      id: "t1",
      op: "translate",
      targetLanguage: "fi",
      segments: [{ id: "a", text: "Hello" }],
    });
    host.dispose();
    await translating;
    await host.handle({ v: 1, id: "s1", op: "status" });
    expect(messages).toHaveLength(1);
  });
});
