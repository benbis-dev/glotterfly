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

function helloOk(port: FakePort): void {
  port.emit({
    v: 1,
    id: "id-1",
    event: "result",
    terminal: "completed",
    protocol: 1,
    capabilities: ["fake-translate"],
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
    port.emit({ v: 1, id: "id-2", event: "result", terminal: "completed" });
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
    port.emit({
      v: 1,
      id: "id-1",
      event: "result",
      terminal: "completed",
      protocol: 1,
      capabilities: [],
    });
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
    port.emit({ v: 1, id: "id-2", event: "result", terminal: "completed" });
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
});

describe("synthetic pipeline", () => {
  it("injects, collects, translates and renders in order", async () => {
    const calls: string[] = [];
    const run = createSyntheticPipeline({
      injectPageScript: (tabId) => {
        calls.push(`inject:${String(tabId)}`);
        return Promise.resolve();
      },
      collectSegments: () => {
        calls.push("collect");
        return Promise.resolve({ ok: true, segments });
      },
      translate: ({ targetLanguage, segments: input }) => {
        calls.push(`translate:${targetLanguage}:${String(input.length)}`);
        return Promise.resolve(input.map((s) => ({ id: s.id, text: `[fi] ${s.text}` })));
      },
      renderSegments: (_tabId, input) => {
        calls.push(`render:${String(input.length)}`);
        return Promise.resolve({ ok: true, rendered: input.length });
      },
    });
    await expect(run({ tabId: 7, targetLanguage: "fi" })).resolves.toEqual({ rendered: 2 });
    expect(calls).toEqual(["inject:7", "collect", "translate:fi:2", "render:2"]);
  });

  it("renders nothing when collection is hostile or oversize", async () => {
    const translate = vi.fn(() => Promise.resolve([]));
    const renderSegments = vi.fn(() => Promise.resolve({ ok: true, rendered: 0 }));
    const run = createSyntheticPipeline({
      injectPageScript: () => Promise.resolve(),
      collectSegments: () =>
        Promise.resolve({
          ok: true,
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
    const run = createSyntheticPipeline({
      injectPageScript: () => Promise.resolve(),
      collectSegments: () => Promise.resolve({ ok: true, segments }),
      translate: () => Promise.reject(new Error("outcome_unknown")),
      renderSegments,
    });
    await expect(run({ tabId: 1, targetLanguage: "fi" })).rejects.toThrow();
    expect(renderSegments).not.toHaveBeenCalled();
  });
});
