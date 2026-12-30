import {
  SyntheticNativeError,
  validateSyntheticSegments,
  type SyntheticSegment,
} from "./native-client";

// User-initiated synthetic pipeline: inject the page script into the
// tab the user acted on, collect bounded readable segments from it,
// send only those segments to the fake native companion, and hand
// validated results back to the same tab for textContent rendering.
// Every step is injected so the sequence and its failure behaviour
// are testable without a browser. Nothing here runs on page load,
// and a failure at any step renders nothing and resends nothing.

export interface SyntheticPipelineDeps {
  injectPageScript(tabId: number): Promise<void>;
  collectSegments(tabId: number): Promise<unknown>;
  translate(request: {
    targetLanguage: string;
    segments: readonly SyntheticSegment[];
  }): Promise<SyntheticSegment[]>;
  renderSegments(tabId: number, segments: readonly SyntheticSegment[]): Promise<unknown>;
}

function parseCollected(raw: unknown): SyntheticSegment[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new SyntheticNativeError("invalid_page_segments", "Page returned no segments.");
  }
  const record = raw as { ok?: unknown; segments?: unknown };
  if (record.ok !== true || !Array.isArray(record.segments)) {
    throw new SyntheticNativeError("invalid_page_segments", "Page returned no segments.");
  }
  const segments: SyntheticSegment[] = [];
  for (const item of record.segments) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new SyntheticNativeError("invalid_page_segments", "Page segment is invalid.");
    }
    const segment = item as { id?: unknown; text?: unknown };
    if (typeof segment.id !== "string" || typeof segment.text !== "string") {
      throw new SyntheticNativeError("invalid_page_segments", "Page segment is invalid.");
    }
    segments.push({ id: segment.id, text: segment.text });
  }
  // Re-validate at the privileged boundary: page content is hostile
  // input even when our own injected script collected it.
  return validateSyntheticSegments(segments);
}

export function createSyntheticPipeline(
  deps: SyntheticPipelineDeps,
): (request: { tabId: number; targetLanguage: string }) => Promise<{ rendered: number }> {
  let busy = false;
  return async ({ tabId, targetLanguage }) => {
    if (busy) {
      throw new SyntheticNativeError("busy", "A synthetic translation is already running.");
    }
    busy = true;
    try {
      await deps.injectPageScript(tabId);
      const segments = parseCollected(await deps.collectSegments(tabId));
      const translated = await deps.translate({ targetLanguage, segments });
      const rendered = await deps.renderSegments(tabId, translated);
      if (
        typeof rendered !== "object" ||
        rendered === null ||
        (rendered as { ok?: unknown }).ok !== true ||
        (rendered as { rendered?: unknown }).rendered !== translated.length
      ) {
        throw new SyntheticNativeError("render_failed", "Page did not render the result.");
      }
      return { rendered: translated.length };
    } finally {
      busy = false;
    }
  };
}
