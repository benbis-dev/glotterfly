import { afterEach, describe, expect, it, vi } from "vitest";
import {
  discoverReadableBlocks,
  normalizeSourceText,
  renderTranslation,
  restoreOriginals,
} from "../../packages/dom/src/index";
import {
  createSyntheticNativeTranslator,
  type NativePort,
} from "../../apps/extension/runtime/native-client";
import { createSyntheticPipeline } from "../../apps/extension/runtime/synthetic-pipeline";
import { createSyntheticPageHandler } from "../../apps/extension/runtime/synthetic-page";

// Minimal fake DOM carrying exactly the surface the real DOM helpers
// and the synthetic page handler use. The handler, pipeline, native
// client and DOM helpers under test are the actual modules; only the
// document, the native port and the message transport are fakes. No
// real browser or native host runs here.
class FakeElement {
  tagName: string;
  textContent: string;
  dataset: Record<string, string | undefined> = {};
  isConnected = true;
  hidden = false;
  ownerDocument: FakeDocument;
  private attributes = new Map<string, string>();

  constructor(ownerDocument: FakeDocument, tagName: string, textContent: string) {
    this.ownerDocument = ownerDocument;
    this.tagName = tagName;
    this.textContent = textContent;
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
  closest(): null {
    return null;
  }
  insertAdjacentElement(position: string, element: FakeElement): void {
    if (position !== "afterend") throw new Error(`unsupported position ${position}`);
    this.ownerDocument.insertAfter(this, element);
  }
  remove(): void {
    this.ownerDocument.remove(this);
  }
}

class FakeDocument {
  elements: FakeElement[] = [];
  documentElement = { dataset: {} as Record<string, string | undefined> };

  addParagraph(text: string): FakeElement {
    const element = new FakeElement(this, "P", text);
    this.elements.push(element);
    return element;
  }
  createElement(tagName: string): FakeElement {
    return new FakeElement(this, tagName.toUpperCase(), "");
  }
  insertAfter(reference: FakeElement, element: FakeElement): void {
    const index = this.elements.indexOf(reference);
    element.isConnected = true;
    this.elements.splice(index + 1, 0, element);
  }
  remove(element: FakeElement): void {
    this.elements = this.elements.filter((candidate) => candidate !== element);
    element.isConnected = false;
  }
  querySelectorAll(selector: string): FakeElement[] {
    if (selector.includes("data-glotterfly-owned")) {
      return this.elements.filter((element) => element.hasAttribute("data-glotterfly-owned"));
    }
    if (selector.includes("data-glotterfly-original-was-hidden")) {
      return this.elements.filter((element) =>
        element.hasAttribute("data-glotterfly-original-was-hidden"),
      );
    }
    return this.elements.filter((element) => element.tagName === "P");
  }
  translations(): string[] {
    return this.elements
      .filter((element) => element.hasAttribute("data-glotterfly-owned"))
      .map((element) => element.textContent);
  }
}

const sender = { id: "ext-id" };

function pageHandler(document: FakeDocument) {
  return createSyntheticPageHandler<FakeElement>({
    document,
    runtimeId: "ext-id",
    discover: () =>
      discoverReadableBlocks(document as unknown as Document) as unknown as FakeElement[],
    render: (element, text) => {
      renderTranslation(element as unknown as HTMLElement, text, "bilingual");
    },
    restore: () => {
      restoreOriginals(document as unknown as Document);
    },
    normalize: normalizeSourceText,
  });
}

function collect(handle: ReturnType<typeof pageHandler>, operationId: string) {
  return handle({ type: "synthetic.collect", operationId }, sender);
}

describe("synthetic page handler correlation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders only the exact collected batch and consumes the operation", () => {
    const document = new FakeDocument();
    document.addParagraph("Original A");
    document.addParagraph("Original B");
    vi.stubGlobal("document", document);
    const handle = pageHandler(document);
    expect(collect(handle, "operation-1")).toEqual({
      ok: true,
      operationId: "operation-1",
      segments: [
        { id: "b00000", text: "Original A" },
        { id: "b00001", text: "Original B" },
      ],
    });
    expect(
      handle(
        {
          type: "synthetic.render",
          operationId: "operation-1",
          segments: [
            { id: "b00000", text: "[fi] Original A" },
            { id: "b00001", text: "[fi] Original B" },
          ],
        },
        sender,
      ),
    ).toEqual({ ok: true, operationId: "operation-1", rendered: 2 });
    expect(document.translations()).toEqual(["[fi] Original A", "[fi] Original B"]);
    // Replay of the consumed operation writes nothing more.
    expect(
      handle(
        {
          type: "synthetic.render",
          operationId: "operation-1",
          segments: [
            { id: "b00000", text: "again" },
            { id: "b00001", text: "again" },
          ],
        },
        sender,
      ),
    ).toMatchObject({ ok: false, rendered: 0 });
    expect(document.translations()).toHaveLength(2);
  });

  it("rejects render after source mutation with zero writes", () => {
    const document = new FakeDocument();
    const first = document.addParagraph("Original A");
    document.addParagraph("Original B");
    vi.stubGlobal("document", document);
    const handle = pageHandler(document);
    collect(handle, "operation-1");
    first.textContent = "Different A";
    expect(
      handle(
        {
          type: "synthetic.render",
          operationId: "operation-1",
          segments: [
            { id: "b00000", text: "[fi] Original A" },
            { id: "b00001", text: "[fi] Original B" },
          ],
        },
        sender,
      ),
    ).toEqual({ ok: false, operationId: "operation-1", rendered: 0 });
    expect(document.translations()).toEqual([]);
  });

  it("rejects a partial batch and a removed node with zero writes", () => {
    const document = new FakeDocument();
    document.addParagraph("Original A");
    const second = document.addParagraph("Original B");
    vi.stubGlobal("document", document);
    const handle = pageHandler(document);

    collect(handle, "operation-1");
    expect(
      handle(
        {
          type: "synthetic.render",
          operationId: "operation-1",
          segments: [{ id: "b00000", text: "[fi] Original A" }],
        },
        sender,
      ),
    ).toMatchObject({ ok: false, rendered: 0 });
    expect(document.translations()).toEqual([]);

    collect(handle, "operation-2");
    second.remove();
    expect(
      handle(
        {
          type: "synthetic.render",
          operationId: "operation-2",
          segments: [
            { id: "b00000", text: "[fi] Original A" },
            { id: "b00001", text: "[fi] Original B" },
          ],
        },
        sender,
      ),
    ).toMatchObject({ ok: false, rendered: 0 });
    expect(document.translations()).toEqual([]);
  });

  it("rejects stale renders after navigation, reinjection and invalidate", () => {
    const document = new FakeDocument();
    document.addParagraph("Original A");
    vi.stubGlobal("document", document);
    const handle = pageHandler(document);
    collect(handle, "operation-1");

    // Navigation: a fresh document and handler have no pending batch.
    const navigated = new FakeDocument();
    navigated.addParagraph("Original A");
    const navigatedHandle = pageHandler(navigated);
    expect(
      navigatedHandle(
        {
          type: "synthetic.render",
          operationId: "operation-1",
          segments: [{ id: "b00000", text: "[fi] Original A" }],
        },
        sender,
      ),
    ).toMatchObject({ ok: false, rendered: 0 });
    expect(navigated.translations()).toEqual([]);

    // Reinjection with a new operation supersedes the old batch.
    collect(handle, "operation-2");
    expect(
      handle(
        {
          type: "synthetic.render",
          operationId: "operation-1",
          segments: [{ id: "b00000", text: "[fi] Original A" }],
        },
        sender,
      ),
    ).toMatchObject({ ok: false, rendered: 0 });

    // Invalidate consumes the pending batch; late render is rejected.
    expect(handle({ type: "synthetic.invalidate", operationId: "operation-2" }, sender)).toEqual({
      ok: true,
      operationId: "operation-2",
      invalidated: true,
    });
    expect(
      handle(
        {
          type: "synthetic.render",
          operationId: "operation-2",
          segments: [{ id: "b00000", text: "[fi] Original A" }],
        },
        sender,
      ),
    ).toMatchObject({ ok: false, rendered: 0 });
    expect(document.translations()).toEqual([]);
  });

  it("rejects malformed messages and other senders", () => {
    const document = new FakeDocument();
    document.addParagraph("Original A");
    vi.stubGlobal("document", document);
    const handle = pageHandler(document);
    expect(handle({ type: "synthetic.collect", operationId: "operation-1" }, { id: "other" })).toBe(
      undefined,
    );
    expect(
      handle({ type: "synthetic.collect", operationId: "operation-1", extra: true }, sender),
    ).toMatchObject({ ok: false, segments: [] });
    collect(handle, "operation-1");
    expect(
      handle(
        {
          type: "synthetic.render",
          operationId: "operation-1",
          segments: [{ id: "b00000", text: "x", extra: true }],
        },
        sender,
      ),
    ).toMatchObject({ ok: false, rendered: 0 });
    expect(document.translations()).toEqual([]);
  });
});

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
  hello(id: string): void {
    this.emit({
      v: 1,
      id,
      event: "result",
      terminal: "completed",
      protocol: 1,
      hostVersion: "0.1.0-prototype",
      capabilities: ["fake-translate"],
      signedIn: false,
      generation: 0,
    });
  }
  completeTranslate(id: string, segments: { id: string; text: string }[]): void {
    segments.forEach((segment, seq) => {
      this.emit({ v: 1, id, event: "chunk", seq, segments: [segment] });
    });
    this.emit({
      v: 1,
      id,
      event: "result",
      terminal: "completed",
      segmentCount: segments.length,
      generation: 0,
    });
  }
}

// Composed regression: user action (pipeline.run) through the actual
// pipeline, actual native client and actual page handler/renderer,
// with only the document, port and transport faked.
function composed() {
  const document = new FakeDocument();
  const first = document.addParagraph("Original A");
  document.addParagraph("Original B");
  vi.stubGlobal("document", document);
  const handle = pageHandler(document);
  const ports: FakePort[] = [];
  let idCounter = 0;
  let operationCounter = 0;
  const pipeline = createSyntheticPipeline({
    injectPageScript: () => Promise.resolve(),
    collectSegments: (_tabId, operationId) =>
      Promise.resolve(handle({ type: "synthetic.collect", operationId }, sender)),
    translate: createSyntheticNativeTranslator({
      connectNative: () => {
        const port = new FakePort();
        ports.push(port);
        return port;
      },
      nextId: () => `id-${String(++idCounter)}`,
      timeoutMs: 1_000,
    }),
    renderSegments: (_tabId, operationId, segments) =>
      Promise.resolve(handle({ type: "synthetic.render", operationId, segments }, sender)),
    invalidate: (_tabId, operationId) =>
      Promise.resolve(handle({ type: "synthetic.invalidate", operationId }, sender)),
    nextOperationId: () => `operation-${String(++operationCounter)}`,
  });
  return { document, first, handle, ports, pipeline };
}

async function driveToTranslate(
  ports: FakePort[],
  helloId: string,
  expectedPorts = 1,
): Promise<FakePort> {
  await vi.waitFor(() => {
    expect(ports).toHaveLength(expectedPorts);
  });
  const port = ports[ports.length - 1];
  if (!port) throw new Error("expected a native port");
  port.hello(helloId);
  expect(port.sent.map((message) => message["op"])).toEqual(["hello", "translate"]);
  return port;
}

describe("composed synthetic user action", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("collects, translates over the native port and renders bilingual", async () => {
    const { document, ports, pipeline } = composed();
    const pending = pipeline.run({ tabId: 7, targetLanguage: "fi" });
    const port = await driveToTranslate(ports, "id-1");
    expect(port.sent[1]).toMatchObject({
      id: "id-2",
      targetLanguage: "fi",
      segments: [
        { id: "b00000", text: "Original A" },
        { id: "b00001", text: "Original B" },
      ],
    });
    port.completeTranslate("id-2", [
      { id: "b00000", text: "[fi] Original A" },
      { id: "b00001", text: "[fi] Original B" },
    ]);
    await expect(pending).resolves.toEqual({ rendered: 2 });
    expect(document.translations()).toEqual(["[fi] Original A", "[fi] Original B"]);
    expect(port.disconnected).toBe(true);
  });

  it("mutation during translation renders nothing", async () => {
    const { document, first, ports, pipeline } = composed();
    const pending = pipeline.run({ tabId: 7, targetLanguage: "fi" });
    const port = await driveToTranslate(ports, "id-1");
    first.textContent = "Different A";
    port.completeTranslate("id-2", [
      { id: "b00000", text: "[fi] Original A" },
      { id: "b00001", text: "[fi] Original B" },
    ]);
    await expect(pending).rejects.toMatchObject({ code: "render_failed" });
    expect(document.translations()).toEqual([]);
  });

  it("stop disconnects the port, prevents late render, retry is a new operation", async () => {
    const { document, handle, ports, pipeline } = composed();
    const pending = pipeline.run({ tabId: 7, targetLanguage: "fi" });
    const port = await driveToTranslate(ports, "id-1");
    expect(pipeline.stop()).toBe(true);
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });
    expect(port.disconnected).toBe(true);
    expect(document.translations()).toEqual([]);
    // The collected batch was invalidated in the page.
    expect(
      handle(
        {
          type: "synthetic.render",
          operationId: "operation-1",
          segments: [
            { id: "b00000", text: "late" },
            { id: "b00001", text: "late" },
          ],
        },
        sender,
      ),
    ).toMatchObject({ ok: false, rendered: 0 });

    // Explicit retry: new operation, new port, renders once.
    const retry = pipeline.run({ tabId: 7, targetLanguage: "fi" });
    const retryPort = await driveToTranslate(ports, "id-3", 2);
    expect(retryPort).not.toBe(port);
    retryPort.completeTranslate("id-4", [
      { id: "b00000", text: "[fi] Original A" },
      { id: "b00001", text: "[fi] Original B" },
    ]);
    await expect(retry).resolves.toEqual({ rendered: 2 });
    expect(document.translations()).toEqual(["[fi] Original A", "[fi] Original B"]);
  });
});

describe("page entrypoint build gate", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    delete (globalThis as Record<string, unknown>)["__glotterflySyntheticListener"];
  });

  async function loadEntrypoint(synthetic: boolean) {
    vi.resetModules();
    const document = new FakeDocument();
    document.addParagraph("Original A");
    document.addParagraph("Original B");
    const listeners: ((message: unknown, sender: unknown, respond: unknown) => void)[] = [];
    vi.stubGlobal("document", document);
    vi.stubGlobal("HTMLElement", FakeElement);
    vi.stubGlobal("__GLOTTERFLY_SYNTHETIC_NATIVE__", synthetic);
    vi.stubGlobal("defineUnlistedScript", (callback: () => void) => callback);
    vi.stubGlobal("browser", {
      runtime: {
        id: "ext-id",
        onMessage: {
          addListener: (listener: (typeof listeners)[number]) => {
            listeners.push(listener);
          },
        },
      },
    });
    delete (globalThis as Record<string, unknown>)["__glotterflySyntheticListener"];
    const specifier = "../../apps/extension/entrypoints/page-translate";
    const module = (await import(/* @vite-ignore */ specifier)) as { default: () => void };
    module.default();
    return { document, listeners, module };
  }

  it("default build registers no listener and cannot collect or render", async () => {
    const { document, listeners } = await loadEntrypoint(false);
    // Original inspect action still runs.
    expect(document.documentElement.dataset["glotterflyDiscoveredBlocks"]).toBe("2");
    // No listener exists to accept synthetic collect/render messages.
    expect(listeners).toHaveLength(0);
    expect(document.translations()).toEqual([]);
  });

  it("synthetic build registers one listener and reinjection keeps it", async () => {
    const { document, listeners, module } = await loadEntrypoint(true);
    expect(listeners).toHaveLength(1);
    module.default();
    expect(listeners).toHaveLength(1);
    const listener = listeners[0];
    if (!listener) throw new Error("expected a listener");
    const responses: unknown[] = [];
    const respond = (response: unknown): void => {
      responses.push(response);
    };
    listener({ type: "synthetic.collect", operationId: "operation-1" }, sender, respond);
    listener(
      {
        type: "synthetic.render",
        operationId: "operation-1",
        segments: [
          { id: "b00000", text: "[fi] Original A" },
          { id: "b00001", text: "[fi] Original B" },
        ],
      },
      sender,
      respond,
    );
    expect(responses).toEqual([
      {
        ok: true,
        operationId: "operation-1",
        segments: [
          { id: "b00000", text: "Original A" },
          { id: "b00001", text: "Original B" },
        ],
      },
      { ok: true, operationId: "operation-1", rendered: 2 },
    ]);
    expect(document.translations()).toEqual(["[fi] Original A", "[fi] Original B"]);
  });
});
