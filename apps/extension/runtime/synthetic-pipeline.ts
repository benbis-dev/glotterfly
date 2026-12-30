import {
  MAX_SYNTHETIC_SEGMENT_CHARS,
  SyntheticNativeError,
  validateSyntheticSegments,
  type SyntheticSegment,
} from "./native-client";

// User-initiated synthetic pipeline: inject the page script into the
// exact top frame of the tab the user acted on, collect bounded
// readable segments from it under a per-operation id, send only
// those segments to the fake native companion, and hand validated
// results back to the same operation for textContent rendering.
// Every step is injected so the sequence and its failure behaviour
// are testable without a browser. Nothing here runs on page load,
// and a failure at any step renders nothing and resends nothing.
//
// Injection returns the exact documentId it landed in, and collect,
// render and invalidate are all pinned to that document. Pinning to
// the tab and frame alone would let a navigation between injection
// and collect deliver the operation to a replacement document with
// an earlier listener, collecting and rendering a page the user
// never acted on. A missing documentId fails closed before any
// message is sent.
//
// Cancellation is operation-scoped: stop() aborts only the current
// operation, which disconnects its native port through the signal,
// invalidates the collected batch in the page so a late render is
// rejected, and releases the busy state. An explicit retry is a new
// operation id on a new port, never a replay.

export interface SyntheticPipelineDeps {
  // Resolves with the documentId of the exact document injected.
  injectPageScript(tabId: number): Promise<string>;
  collectSegments(tabId: number, documentId: string, operationId: string): Promise<unknown>;
  translate(request: {
    targetLanguage: string;
    segments: readonly SyntheticSegment[];
    signal: AbortSignal;
  }): Promise<SyntheticSegment[]>;
  renderSegments(
    tabId: number,
    documentId: string,
    operationId: string,
    segments: readonly SyntheticSegment[],
  ): Promise<unknown>;
  // Best-effort invalidation of the collected batch in the page.
  // Optional so unit seams can omit it; the background wires it.
  invalidate?(tabId: number, documentId: string, operationId: string): Promise<unknown>;
  nextOperationId?: () => string;
}

export interface SyntheticPipeline {
  run: (request: {
    tabId: number;
    targetLanguage: string;
    signal?: AbortSignal;
  }) => Promise<{ rendered: number }>;
  // Stops the current operation, if any. Returns whether there was
  // an operation to stop.
  stop: () => boolean;
}

interface PageRaw {
  ok?: unknown;
  operationId?: unknown;
  segments?: unknown;
  rendered?: unknown;
  id?: unknown;
  text?: unknown;
  [key: string]: unknown;
}

function isRecord(value: unknown): value is PageRaw {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(record: PageRaw, keys: readonly string[]): boolean {
  const actual = Object.keys(record);
  return actual.length === keys.length && keys.every((key) => key in record);
}

function parseCollected(raw: unknown, operationId: string): SyntheticSegment[] {
  if (
    !isRecord(raw) ||
    !hasExactKeys(raw, ["ok", "operationId", "segments"]) ||
    raw.ok !== true ||
    raw.operationId !== operationId ||
    !Array.isArray(raw.segments)
  ) {
    throw new SyntheticNativeError("invalid_page_segments", "Page returned no segments.");
  }
  const segments: SyntheticSegment[] = [];
  for (const item of raw.segments) {
    if (
      !isRecord(item) ||
      !hasExactKeys(item, ["id", "text"]) ||
      typeof item.id !== "string" ||
      typeof item.text !== "string"
    ) {
      throw new SyntheticNativeError("invalid_page_segments", "Page segment is invalid.");
    }
    segments.push({ id: item.id, text: item.text });
  }
  // Re-validate at the privileged boundary: page content is hostile
  // input even when our own injected script collected it.
  return validateSyntheticSegments(segments);
}

// The translated set must be exactly the collected set before any
// render message is sent. The native client already guarantees
// this; checking again here keeps a partial or foreign batch from
// ever reaching the page if a seam misbehaves.
function validateTranslated(
  collected: readonly SyntheticSegment[],
  translated: readonly SyntheticSegment[],
): SyntheticSegment[] {
  const wanted = new Set(collected.map((segment) => segment.id));
  const seen = new Set<string>();
  for (const segment of translated) {
    if (
      !wanted.has(segment.id) ||
      seen.has(segment.id) ||
      typeof segment.text !== "string" ||
      segment.text.length < 1 ||
      segment.text.length > MAX_SYNTHETIC_SEGMENT_CHARS + 16
    ) {
      throw new SyntheticNativeError("invalid_host_message", "Translated set is invalid.");
    }
    seen.add(segment.id);
  }
  if (seen.size !== wanted.size) {
    throw new SyntheticNativeError("invalid_host_message", "Translated set is incomplete.");
  }
  return collected.map((segment) => {
    const match = translated.find((candidate) => candidate.id === segment.id);
    return { id: segment.id, text: match?.text ?? "" };
  });
}

function cancelledError(): SyntheticNativeError {
  return new SyntheticNativeError("cancelled", "Synthetic translation was cancelled.");
}

export function createSyntheticPipeline(deps: SyntheticPipelineDeps): SyntheticPipeline {
  let counter = 0;
  const nextOperationId =
    deps.nextOperationId ?? (() => `op-${String(++counter)}-${globalThis.crypto.randomUUID()}`);
  let current:
    | { controller: AbortController; tabId: number; operationId: string; documentId?: string }
    | undefined;

  const stop = (): boolean => {
    if (!current) return false;
    const { controller, tabId, operationId, documentId } = current;
    controller.abort();
    // Invalidate the collected batch in the exact injected document
    // so even a render message already in flight is rejected there.
    // Best effort: the abort already prevents this pipeline from
    // sending one. Before injection completes there is no document
    // or batch to invalidate, and the abort prevents any collect.
    if (documentId !== undefined) {
      void deps.invalidate?.(tabId, documentId, operationId).catch(() => undefined);
    }
    return true;
  };

  const run: SyntheticPipeline["run"] = async ({ tabId, targetLanguage, signal }) => {
    if (current) {
      throw new SyntheticNativeError("busy", "A synthetic translation is already running.");
    }
    if (signal?.aborted) throw cancelledError();
    const controller = new AbortController();
    const operationId = nextOperationId();
    const operation: {
      controller: AbortController;
      tabId: number;
      operationId: string;
      documentId?: string;
    } = { controller, tabId, operationId };
    current = operation;
    const onExternalAbort = (): void => {
      controller.abort();
    };
    signal?.addEventListener("abort", onExternalAbort, { once: true });
    const throwIfCancelled = (): void => {
      if (controller.signal.aborted) throw cancelledError();
    };
    try {
      const documentId = await deps.injectPageScript(tabId);
      throwIfCancelled();
      if (typeof documentId !== "string" || documentId.length === 0) {
        throw new SyntheticNativeError("invalid_document", "Injection returned no document id.");
      }
      operation.documentId = documentId;
      const segments = parseCollected(
        await deps.collectSegments(tabId, documentId, operationId),
        operationId,
      );
      throwIfCancelled();
      const translated = validateTranslated(
        segments,
        await deps.translate({ targetLanguage, segments, signal: controller.signal }),
      );
      // A stop that landed while translating must never render,
      // even if the host answered at the same moment.
      throwIfCancelled();
      const rendered = await deps.renderSegments(tabId, documentId, operationId, translated);
      if (
        !isRecord(rendered) ||
        !hasExactKeys(rendered, ["ok", "operationId", "rendered"]) ||
        rendered.ok !== true ||
        rendered.operationId !== operationId ||
        rendered.rendered !== translated.length
      ) {
        // A stop that invalidated the batch in the page surfaces as
        // a rejected render; report it as the cancellation it was.
        throwIfCancelled();
        throw new SyntheticNativeError("render_failed", "Page did not render the result.");
      }
      // A stop arriving after the page already rendered was too
      // late to prevent it; report the render truthfully instead of
      // claiming a cancellation that did not happen.
      return { rendered: translated.length };
    } finally {
      signal?.removeEventListener("abort", onExternalAbort);
      if (current === operation) current = undefined;
    }
  };

  return { run, stop };
}
