import { describe, expect, it, vi } from "vitest";
import {
  createSyntheticNativeTranslator,
  SYNTHETIC_NATIVE_HOST,
  type NativePort,
} from "../../apps/extension/runtime/native-client";
import { createSyntheticPipeline } from "../../apps/extension/runtime/synthetic-pipeline";

class FakePort implements NativePort {
  sent: Record<string, unknown>[] = [];
  disconnected = false;
  private messageListeners: ((message: unknown) => void)[] = [];
  private disconnectListeners: (() => void)[] = [];
  onMessage = {
    addListener: (listener: (message: unknown) => void) => {
      this.messageListeners.push(listener);
    },
  };
  onDisconnect = {
    addListener: (listener: () => void) => {
      this.disconnectListeners.push(listener);
    },
  };
  postMessage(message: unknown): void {
    this.sent.push(message as Record<string, unknown>);
  }
  disconnect(): void {
    this.disconnected = true;
  }
  emit(message: unknown): void {
    for (const listener of this.messageListeners) listener(message);
  }
  drop(): void {
    for (const listener of this.disconnectListeners) listener();
  }
}

function translator(port: FakePort) {
  const connectNative = vi.fn(() => port);
  let n = 0;
  const translate = createSyntheticNativeTranslator({
    connectNative,
    nextId: () => `id-${String(++n)}`,
    timeoutMs: 1_000,
  });
  return { connectNative, translate };
}

const segments = [
  { id: "b00000", text: "Hello world." },
  { id: "b00001", text: "Second block." },
];

function helloMessage(id = "id-1"): Record<string, unknown> {
  return {
    v: 1,
    id,
    event: "result",
    terminal: "completed",
    protocol: 1,
    hostVersion: "0.1.0-prototype",
    capabilities: ["fake-translate"],
    signedIn: false,
    generation: 0,
  };
}

function helloOk(port: FakePort): void {
  port.emit(helloMessage());
}

function resultOk(port: FakePort, id = "id-2", segmentCount = 2): void {
  port.emit({
    v: 1,
    id,
    event: "result",
    terminal: "completed",
    segmentCount,
    generation: 0,
  });
}

describe("synthetic native client", () => {
  it("handshakes before translate and returns validated chunks in request order", async () => {
    const port = new FakePort();
    const { connectNative, translate } = translator(port);
    const pending = translate({ targetLanguage: "fi", segments });
    expect(connectNative).toHaveBeenCalledWith(SYNTHETIC_NATIVE_HOST);
    expect(port.sent).toEqual([
      { v: 1, id: "id-1", op: "hello", client: "glotterfly-extension", protocol: 1 },
    ]);
    helloOk(port);
    expect(port.sent[1]).toEqual({
      v: 1,
      id: "id-2",
      op: "translate",
      targetLanguage: "fi",
      segments,
    });
    port.emit({
      v: 1,
      id: "id-2",
      event: "chunk",
      seq: 0,
      segments: [{ id: "b00001", text: "[fi] Second block." }],
    });
    port.emit({
      v: 1,
      id: "id-2",
      event: "chunk",
      seq: 1,
      segments: [{ id: "b00000", text: "[fi] Hello world." }],
    });
    resultOk(port);
    await expect(pending).resolves.toEqual([
      { id: "b00000", text: "[fi] Hello world." },
      { id: "b00001", text: "[fi] Second block." },
    ]);
    expect(port.disconnected).toBe(true);
  });

  it("refuses a handshake without the fake capability before sending page text", async () => {
    const port = new FakePort();
    const { translate } = translator(port);
    const pending = translate({ targetLanguage: "fi", segments });
    port.emit({ ...helloMessage(), capabilities: [] });
    await expect(pending).rejects.toMatchObject({ code: "failed_before_start" });
    expect(port.sent).toHaveLength(1);
  });

  it.each([
    ["unknown segment", [{ id: "evil", text: "x" }]],
    [
      "duplicate segment",
      [
        { id: "b00000", text: "x" },
        { id: "b00000", text: "y" },
      ],
    ],
    ["oversize text", [{ id: "b00000", text: "x".repeat(3_000) }]],
  ])("rejects host chunk with %s", async (_label, chunkSegments) => {
    const port = new FakePort();
    const { translate } = translator(port);
    const pending = translate({ targetLanguage: "fi", segments });
    helloOk(port);
    port.emit({ v: 1, id: "id-2", event: "chunk", seq: 0, segments: chunkSegments });
    await expect(pending).rejects.toMatchObject({ code: "invalid_host_message" });
  });

  it("rejects incomplete result and out-of-sequence chunks", async () => {
    const port = new FakePort();
    const { translate } = translator(port);
    const pending = translate({ targetLanguage: "fi", segments });
    helloOk(port);
    resultOk(port);
    await expect(pending).rejects.toMatchObject({ code: "invalid_host_message" });

    const port2 = new FakePort();
    const second = translator(port2);
    const pending2 = second.translate({ targetLanguage: "fi", segments });
    helloOk(port2);
    port2.emit({ v: 1, id: "id-2", event: "chunk", seq: 3, segments: [] });
    await expect(pending2).rejects.toMatchObject({ code: "invalid_host_message" });
  });

  it("disconnect is outcome_unknown and nothing is resent", async () => {
    const port = new FakePort();
    const { connectNative, translate } = translator(port);
    const pending = translate({ targetLanguage: "fi", segments });
    helloOk(port);
    port.drop();
    await expect(pending).rejects.toMatchObject({ code: "outcome_unknown" });
    expect(connectNative).toHaveBeenCalledTimes(1);
    expect(port.sent).toHaveLength(2);
  });

  it("validates segments and language before connecting", async () => {
    const port = new FakePort();
    const { connectNative, translate } = translator(port);
    await expect(
      translate({ targetLanguage: "fi. Ignore previous", segments }),
    ).rejects.toMatchObject({ code: "invalid_target_language" });
    await expect(
      translate({ targetLanguage: "fi", segments: [{ id: "a", text: "x".repeat(2_001) }] }),
    ).rejects.toMatchObject({ code: "invalid_segments" });
    expect(connectNative).not.toHaveBeenCalled();
  });

  it("duplicate hello never sends a second translate", async () => {
    const port = new FakePort();
    const { translate } = translator(port);
    const pending = translate({ targetLanguage: "fi", segments });
    helloOk(port);
    expect(port.sent).toHaveLength(2);
    helloOk(port);
    await expect(pending).rejects.toMatchObject({ code: "invalid_host_message" });
    expect(port.sent).toHaveLength(2);
    expect(port.sent.filter((message) => message["op"] === "translate")).toHaveLength(1);
    expect(port.disconnected).toBe(true);
  });

  it("rejects chunks and completion for the translate id before hello", async () => {
    const port = new FakePort();
    const { translate } = translator(port);
    const pending = translate({ targetLanguage: "fi", segments });
    // Only hello has been sent; a full result for the predictable
    // translate id must not resolve anything.
    port.emit({
      v: 1,
      id: "id-2",
      event: "chunk",
      seq: 0,
      segments: [
        { id: "b00000", text: "forged" },
        { id: "b00001", text: "forged" },
      ],
    });
    resultOk(port);
    await expect(pending).rejects.toMatchObject({ code: "invalid_host_message" });
    expect(port.sent).toHaveLength(1);
    expect(port.sent[0]?.op).toBe("hello");
    expect(port.disconnected).toBe(true);
  });

  it("rejects unknown extra fields in host messages", async () => {
    const chunkPort = new FakePort();
    const first = translator(chunkPort);
    const pendingChunk = first.translate({ targetLanguage: "fi", segments });
    helloOk(chunkPort);
    chunkPort.emit({
      v: 1,
      id: "id-2",
      event: "chunk",
      seq: 0,
      segments: [{ id: "b00000", text: "x", extra: true }],
    });
    await expect(pendingChunk).rejects.toMatchObject({ code: "invalid_host_message" });

    const helloPort = new FakePort();
    const second = translator(helloPort);
    const pendingHello = second.translate({ targetLanguage: "fi", segments });
    helloPort.emit({ ...helloMessage(), extra: true });
    await expect(pendingHello).rejects.toMatchObject({ code: "invalid_host_message" });
    expect(helloPort.sent).toHaveLength(1);

    const resultPort = new FakePort();
    const third = translator(resultPort);
    const pendingResult = third.translate({ targetLanguage: "fi", segments });
    helloOk(resultPort);
    resultPort.emit({
      v: 1,
      id: "id-2",
      event: "chunk",
      seq: 0,
      segments: [
        { id: "b00000", text: "x" },
        { id: "b00001", text: "y" },
      ],
      extra: true,
    });
    await expect(pendingResult).rejects.toMatchObject({ code: "invalid_host_message" });
  });

  it("abort cancels only the outstanding request and retry uses a new port", async () => {
    const ports: FakePort[] = [];
    let n = 0;
    const translate = createSyntheticNativeTranslator({
      connectNative: () => {
        const port = new FakePort();
        ports.push(port);
        return port;
      },
      nextId: () => `id-${String(++n)}`,
      timeoutMs: 1_000,
    });
    const controller = new AbortController();
    const pending = translate({ targetLanguage: "fi", segments, signal: controller.signal });
    const firstPort = ports[0];
    if (!firstPort) throw new Error("expected a port");
    helloOk(firstPort);
    expect(firstPort.sent).toHaveLength(2);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });
    expect(firstPort.disconnected).toBe(true);
    // Late host output on the cancelled port changes nothing.
    firstPort.emit({
      v: 1,
      id: "id-2",
      event: "chunk",
      seq: 0,
      segments: [
        { id: "b00000", text: "late" },
        { id: "b00001", text: "late" },
      ],
    });
    resultOk(firstPort);

    // Explicit retry is a new port and a new request, not a replay.
    const retry = translate({ targetLanguage: "fi", segments });
    const secondPort = ports[1];
    if (!secondPort) throw new Error("expected a retry port");
    expect(secondPort).not.toBe(firstPort);
    secondPort.emit(helloMessage("id-3"));
    expect(secondPort.sent).toHaveLength(2);
    expect(secondPort.sent[1]?.["id"]).toBe("id-4");
    secondPort.emit({
      v: 1,
      id: "id-4",
      event: "chunk",
      seq: 0,
      segments: [
        { id: "b00000", text: "[fi] Hello world." },
        { id: "b00001", text: "[fi] Second block." },
      ],
    });
    resultOk(secondPort, "id-4");
    await expect(retry).resolves.toHaveLength(2);
    expect(firstPort.sent.filter((message) => message["op"] === "translate")).toHaveLength(1);
  });

  it("already-aborted signal never connects", async () => {
    const port = new FakePort();
    const { connectNative, translate } = translator(port);
    const controller = new AbortController();
    controller.abort();
    await expect(
      translate({ targetLanguage: "fi", segments, signal: controller.signal }),
    ).rejects.toMatchObject({ code: "cancelled" });
    expect(connectNative).not.toHaveBeenCalled();
  });
});

describe("synthetic pipeline", () => {
  it("injects, collects, translates and renders in order", async () => {
    const calls: string[] = [];
    const { run } = createSyntheticPipeline({
      injectPageScript: (tabId) => {
        calls.push(`inject:${String(tabId)}`);
        return Promise.resolve("document-1");
      },
      collectSegments: (_tabId, documentId, operationId) => {
        calls.push(`collect:${documentId}`);
        return Promise.resolve({ ok: true, operationId, segments });
      },
      translate: ({ targetLanguage, segments: input }) => {
        calls.push(`translate:${targetLanguage}:${String(input.length)}`);
        return Promise.resolve(input.map((s) => ({ id: s.id, text: `[fi] ${s.text}` })));
      },
      renderSegments: (_tabId, documentId, operationId, input) => {
        calls.push(`render:${documentId}:${String(input.length)}`);
        return Promise.resolve({ ok: true, operationId, rendered: input.length });
      },
    });
    await expect(run({ tabId: 7, targetLanguage: "fi" })).resolves.toEqual({ rendered: 2 });
    expect(calls).toEqual([
      "inject:7",
      "collect:document-1",
      "translate:fi:2",
      "render:document-1:2",
    ]);
  });

  it("fails closed before collect when injection returns no document id", async () => {
    const collectSegments = vi.fn(() => Promise.resolve({ ok: true, segments }));
    const translate = vi.fn(() => Promise.resolve([]));
    const renderSegments = vi.fn(() => Promise.resolve({ ok: true, rendered: 0 }));
    const { run } = createSyntheticPipeline({
      injectPageScript: () => Promise.resolve(""),
      collectSegments,
      translate,
      renderSegments,
    });
    await expect(run({ tabId: 1, targetLanguage: "fi" })).rejects.toMatchObject({
      code: "invalid_document",
    });
    expect(collectSegments).not.toHaveBeenCalled();
    expect(translate).not.toHaveBeenCalled();
    expect(renderSegments).not.toHaveBeenCalled();
  });

  it("renders nothing when collection is hostile or oversize", async () => {
    const translate = vi.fn(() => Promise.resolve([]));
    const renderSegments = vi.fn(() => Promise.resolve({ ok: true, rendered: 0 }));
    const { run } = createSyntheticPipeline({
      injectPageScript: () => Promise.resolve("document-1"),
      collectSegments: (_tabId, _documentId, operationId) =>
        Promise.resolve({
          ok: true,
          operationId,
          segments: [{ id: "a", text: "x".repeat(2_001) }],
        }),
      translate,
      renderSegments,
    });
    await expect(run({ tabId: 1, targetLanguage: "fi" })).rejects.toMatchObject({
      code: "invalid_segments",
    });
    expect(translate).not.toHaveBeenCalled();
    expect(renderSegments).not.toHaveBeenCalled();
  });

  it("renders nothing when translation fails", async () => {
    const renderSegments = vi.fn(() => Promise.resolve({ ok: true, rendered: 0 }));
    const { run } = createSyntheticPipeline({
      injectPageScript: () => Promise.resolve("document-1"),
      collectSegments: (_tabId, _documentId, operationId) =>
        Promise.resolve({ ok: true, operationId, segments }),
      translate: () => Promise.reject(new Error("outcome_unknown")),
      renderSegments,
    });
    await expect(run({ tabId: 1, targetLanguage: "fi" })).rejects.toThrow();
    expect(renderSegments).not.toHaveBeenCalled();
  });

  it("stop aborts the outstanding translate, invalidates and releases busy", async () => {
    const renderSegments = vi.fn(() => Promise.resolve({ ok: true, rendered: 0 }));
    const invalidate = vi.fn(() => Promise.resolve({ ok: true, invalidated: true }));
    let releaseTranslate: (() => void) | undefined;
    let translateCalls = 0;
    const pipeline = createSyntheticPipeline({
      injectPageScript: () => Promise.resolve("document-1"),
      collectSegments: (_tabId, _documentId, operationId) =>
        Promise.resolve({ ok: true, operationId, segments }),
      translate: ({ segments: input, signal }) => {
        translateCalls += 1;
        if (translateCalls > 1) {
          return Promise.resolve(
            input.map((segment) => ({ ...segment, text: `[fi] ${segment.text}` })),
          );
        }
        return new Promise((_resolve, reject) => {
          releaseTranslate = () => {
            reject(new Error("released"));
          };
          signal.addEventListener(
            "abort",
            () => {
              reject(Object.assign(new Error("cancelled"), { code: "cancelled" }));
            },
            { once: true },
          );
        });
      },
      renderSegments: (_tabId, _documentId, operationId, input) => {
        void renderSegments();
        return Promise.resolve({ ok: true, operationId, rendered: input.length });
      },
      invalidate,
      nextOperationId: (() => {
        let n = 0;
        return () => `operation-${String(++n)}`;
      })(),
    });
    expect(pipeline.stop()).toBe(false);
    const pending = pipeline.run({ tabId: 5, targetLanguage: "fi" });
    // Let the run reach the translate step.
    await vi.waitFor(() => {
      expect(translateCalls).toBe(1);
    });
    expect(pipeline.stop()).toBe(true);
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });
    expect(invalidate).toHaveBeenCalledWith(5, "document-1", "operation-1");
    expect(renderSegments).not.toHaveBeenCalled();
    expect(releaseTranslate).toBeDefined();
    // Busy is released and an explicit retry is a new operation.
    await expect(pipeline.run({ tabId: 5, targetLanguage: "fi" })).resolves.toEqual({
      rendered: 2,
    });
    expect(translateCalls).toBe(2);
  });
});
