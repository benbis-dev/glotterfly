import {
  discoverReadableBlocks,
  renderTranslation,
  restoreOriginals,
  normalizeSourceText,
} from "@glotterfly/dom";

// Injected only after a user action on the tab (activeTab). In the
// default build it only records how many readable blocks exist. The
// synthetic variant additionally answers collect and render requests
// from this extension's own background: bounded readable segments
// out, validated translated segments back in, rendered with
// textContent. Page code never sees a credential, host name or URL,
// and this script starts nothing on its own.

const MAX_SEGMENTS = 32;
const MAX_SEGMENT_CHARS = 2_000;
const MAX_TOTAL_CHARS = 8_000;
const SEGMENT_ID = /^[A-Za-z0-9_-]{1,64}$/;

interface CollectedSegment {
  id: string;
  text: string;
}

export default defineUnlistedScript(() => {
  const blocks = discoverReadableBlocks(document);
  document.documentElement.dataset.glotterflyDiscoveredBlocks = String(blocks.length);

  const marker = "__glotterflySyntheticListener";
  const scope = globalThis as Record<string, unknown>;
  if (scope[marker] === true) return;
  scope[marker] = true;

  let elementsById = new Map<string, HTMLElement>();

  browser.runtime.onMessage.addListener((rawMessage, sender, sendResponse) => {
    if (sender.id !== browser.runtime.id) return undefined;
    if (typeof rawMessage !== "object" || rawMessage === null) return undefined;
    const message = rawMessage as Record<string, unknown>;

    if (message.type === "synthetic.collect") {
      restoreOriginals(document);
      elementsById = new Map();
      const readable = discoverReadableBlocks(document);
      const segments: CollectedSegment[] = [];
      let total = 0;
      readable.forEach((element, index) => {
        if (segments.length >= MAX_SEGMENTS) return;
        if (!(element instanceof HTMLElement)) return;
        const text = normalizeSourceText(element.textContent ?? "");
        if (!text || text.length > MAX_SEGMENT_CHARS) return;
        if (total + text.length > MAX_TOTAL_CHARS) return;
        const id = `b${index.toString().padStart(5, "0")}`;
        element.dataset.glotterflyBlockId = `block-${index.toString().padStart(5, "0")}`;
        elementsById.set(id, element);
        segments.push({ id, text });
        total += text.length;
      });
      sendResponse({ ok: segments.length > 0, segments });
      return undefined;
    }

    if (message.type === "synthetic.render") {
      const rawSegments = message.segments;
      if (!Array.isArray(rawSegments) || rawSegments.length > MAX_SEGMENTS) {
        sendResponse({ ok: false, rendered: 0 });
        return undefined;
      }
      let rendered = 0;
      for (const item of rawSegments) {
        if (typeof item !== "object" || item === null) continue;
        const segment = item as Record<string, unknown>;
        const id = segment.id;
        const text = segment.text;
        if (typeof id !== "string" || !SEGMENT_ID.test(id)) continue;
        if (typeof text !== "string" || text.length < 1 || text.length > MAX_SEGMENT_CHARS + 16)
          continue;
        const element = elementsById.get(id);
        if (!element?.isConnected) continue;
        renderTranslation(element, text, "bilingual");
        rendered += 1;
      }
      sendResponse({ ok: rendered === rawSegments.length, rendered });
      return undefined;
    }

    return undefined;
  });
});
