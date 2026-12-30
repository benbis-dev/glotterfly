// Synthetic page-side collect/render handler. This module is only
// registered by the page script in the explicitly opted-in synthetic
// variant build; the default build never installs it. It answers
// only this extension's own background, only for one bounded
// operation at a time, and renders with textContent through the
// injected renderer. Page code never sees a credential, host name
// or URL, and this handler starts nothing on its own.
//
// Collection and rendering are bound to a per-operation id and to
// the exact original text of every collected node in this document.
// Render prevalidates the entire returned set against the current
// nodes before the first DOM write, so a mutated, removed, stale or
// partial batch writes nothing at all. Each operation is one-shot:
// a render, invalidate or replacement collect consumes it, and a
// replayed operation id is rejected for the rest of this document's
// lifetime. Consumed ids are kept under an explicit bound; once it
// is reached new operations fail closed instead of evicting an old
// id and silently reopening it.

export const MAX_SYNTHETIC_CONSUMED_OPERATIONS = 128;
export const MAX_SYNTHETIC_PAGE_SEGMENTS = 32;
export const MAX_SYNTHETIC_PAGE_SEGMENT_CHARS = 2_000;
export const MAX_SYNTHETIC_PAGE_TOTAL_CHARS = 8_000;

const SEGMENT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const OPERATION_ID = /^[A-Za-z0-9_-]{8,64}$/;

export interface SyntheticPageElement {
  textContent: string | null;
  isConnected: boolean;
  ownerDocument: unknown;
  dataset: { glotterflyBlockId?: string; [key: string]: string | undefined };
}

export interface SyntheticPageDeps<E extends SyntheticPageElement> {
  // Identity token for the exact document this handler was injected
  // into. Collected nodes must still belong to it at render time.
  document: unknown;
  runtimeId: string;
  discover(): E[];
  render(element: E, text: string): void;
  restore(): void;
  normalize(text: string): string;
}

export type SyntheticPageResponse =
  | { ok: boolean; operationId: string; segments: { id: string; text: string }[] }
  | { ok: boolean; operationId: string; rendered: number }
  | { ok: boolean; operationId: string; invalidated: boolean };

interface Collected<E extends SyntheticPageElement> {
  element: E;
  originalText: string;
  blockId: string;
}

interface PageRaw {
  type?: unknown;
  operationId?: unknown;
  segments?: unknown;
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

function operationIdOf(message: PageRaw): string | undefined {
  return typeof message.operationId === "string" && OPERATION_ID.test(message.operationId)
    ? message.operationId
    : undefined;
}

export function createSyntheticPageHandler<E extends SyntheticPageElement>(
  deps: SyntheticPageDeps<E>,
): (rawMessage: unknown, sender: { id?: string }) => SyntheticPageResponse | undefined {
  let pendingOperationId: string | undefined;
  let collectedById = new Map<string, Collected<E>>();
  // Every consumed operation id in this document, bounded by
  // MAX_SYNTHETIC_CONSUMED_OPERATIONS. A collect or render replaying
  // any of them is rejected even though no batch is pending.
  // Admission below always reserves a slot for the pending
  // operation, so consuming it can never overflow the bound or
  // force an eviction.
  const consumedOperationIds = new Set<string>();

  const consumePending = (): void => {
    if (pendingOperationId !== undefined) consumedOperationIds.add(pendingOperationId);
    pendingOperationId = undefined;
    collectedById = new Map();
  };

  // Whether one more id can be remembered on top of the consumed
  // set and the pending operation's reserved slot.
  const canRememberAnother = (): boolean =>
    consumedOperationIds.size + (pendingOperationId === undefined ? 0 : 1) <
    MAX_SYNTHETIC_CONSUMED_OPERATIONS;

  return (rawMessage, sender) => {
    if (!deps.runtimeId || sender.id !== deps.runtimeId) return undefined;
    if (!isRecord(rawMessage)) return undefined;
    const message = rawMessage;

    if (message.type === "synthetic.collect") {
      const operationId = operationIdOf(message);
      if (!operationId || !hasExactKeys(message, ["type", "operationId"])) {
        return { ok: false, operationId: operationId ?? "", segments: [] };
      }
      if (
        operationId === pendingOperationId ||
        consumedOperationIds.has(operationId) ||
        // Fail closed at the bound: admitting this operation would
        // leave no slot to remember it once consumed, unless an
        // older id were evicted and reopened.
        !canRememberAnother()
      ) {
        return { ok: false, operationId, segments: [] };
      }
      // A new operation supersedes any previous one: restore the old
      // rendering and drop its nodes before collecting afresh, so a
      // late render for the old operation can never match.
      consumePending();
      deps.restore();
      const segments: { id: string; text: string }[] = [];
      const nextCollected = new Map<string, Collected<E>>();
      let total = 0;
      deps.discover().forEach((element, index) => {
        if (segments.length >= MAX_SYNTHETIC_PAGE_SEGMENTS) return;
        if (!element.isConnected || element.ownerDocument !== deps.document) return;
        const text = deps.normalize(element.textContent ?? "");
        if (!text || text.length > MAX_SYNTHETIC_PAGE_SEGMENT_CHARS) return;
        if (total + text.length > MAX_SYNTHETIC_PAGE_TOTAL_CHARS) return;
        const id = `b${index.toString().padStart(5, "0")}`;
        const blockId = `block-${index.toString().padStart(5, "0")}`;
        element.dataset.glotterflyBlockId = blockId;
        nextCollected.set(id, { element, originalText: text, blockId });
        segments.push({ id, text });
        total += text.length;
      });
      if (segments.length === 0) {
        consumedOperationIds.add(operationId);
        return { ok: false, operationId, segments: [] };
      }
      pendingOperationId = operationId;
      collectedById = nextCollected;
      return { ok: true, operationId, segments };
    }

    if (message.type === "synthetic.invalidate") {
      const operationId = operationIdOf(message);
      if (!operationId || !hasExactKeys(message, ["type", "operationId"])) {
        return { ok: false, operationId: operationId ?? "", invalidated: false };
      }
      // Remember the invalidated id even when nothing is pending, so
      // a collect or render for it arriving afterwards is rejected.
      const wasPending = operationId === pendingOperationId;
      if (wasPending) {
        consumePending();
        return { ok: true, operationId, invalidated: true };
      }
      if (consumedOperationIds.has(operationId)) {
        return { ok: true, operationId, invalidated: false };
      }
      if (!canRememberAnother()) {
        // At the bound this id cannot be remembered without
        // evicting an older one or taking the pending operation's
        // reserved slot, so fail closed. New collects are rejected
        // at the bound too, so the id still cannot be admitted.
        return { ok: false, operationId, invalidated: false };
      }
      consumedOperationIds.add(operationId);
      return { ok: true, operationId, invalidated: false };
    }

    if (message.type === "synthetic.render") {
      const operationId = operationIdOf(message);
      const reject = (): SyntheticPageResponse => ({
        ok: false,
        operationId: operationId ?? "",
        rendered: 0,
      });
      if (
        !operationId ||
        !hasExactKeys(message, ["type", "operationId", "segments"]) ||
        operationId !== pendingOperationId ||
        !Array.isArray(message.segments) ||
        message.segments.length !== collectedById.size ||
        message.segments.length < 1
      ) {
        // A render attempt for the pending operation consumes it,
        // valid or not, so it cannot be retried into a later state.
        if (operationId !== undefined && operationId === pendingOperationId) consumePending();
        return reject();
      }
      // Prevalidate the entire returned set against the current
      // nodes before the first DOM write. Any stale, mutated,
      // removed, duplicated, missing or extra segment rejects the
      // whole batch with zero writes.
      const batch: { element: E; text: string }[] = [];
      const seen = new Set<string>();
      for (const item of message.segments) {
        if (
          !isRecord(item) ||
          !hasExactKeys(item, ["id", "text"]) ||
          typeof item.id !== "string" ||
          !SEGMENT_ID.test(item.id) ||
          typeof item.text !== "string" ||
          item.text.length < 1 ||
          item.text.length > MAX_SYNTHETIC_PAGE_SEGMENT_CHARS + 16 ||
          seen.has(item.id)
        ) {
          consumePending();
          return reject();
        }
        const collected = collectedById.get(item.id);
        if (
          !collected ||
          !collected.element.isConnected ||
          collected.element.ownerDocument !== deps.document ||
          collected.element.dataset.glotterflyBlockId !== collected.blockId ||
          deps.normalize(collected.element.textContent ?? "") !== collected.originalText
        ) {
          consumePending();
          return reject();
        }
        seen.add(item.id);
        batch.push({ element: collected.element, text: item.text });
      }
      consumePending();
      try {
        for (const { element, text } of batch) deps.render(element, text);
      } catch {
        // Never leave a partial batch visible.
        deps.restore();
        return reject();
      }
      return { ok: true, operationId, rendered: batch.length };
    }

    return undefined;
  };
}
