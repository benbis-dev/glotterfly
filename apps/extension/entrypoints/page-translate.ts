import {
  discoverReadableBlocks,
  renderTranslation,
  restoreOriginals,
  normalizeSourceText,
} from "@glotterfly/dom";
import { createSyntheticPageHandler } from "../runtime/synthetic-page";

// Injected only after a user action on the tab (activeTab), into the
// top frame only. In the default build it only records how many
// readable blocks exist: no listener is registered and no synthetic
// message can collect or alter the page. The synthetic variant
// additionally answers collect, render and invalidate requests from
// this extension's own background, bound to a per-operation id and
// the exact collected text in this document. The compile-time flag
// keeps the synthetic handler out of the default bundle entirely.
declare const __GLOTTERFLY_SYNTHETIC_NATIVE__: boolean;

export default defineUnlistedScript(() => {
  const blocks = discoverReadableBlocks(document);
  document.documentElement.dataset.glotterflyDiscoveredBlocks = String(blocks.length);

  if (!__GLOTTERFLY_SYNTHETIC_NATIVE__) return;

  const marker = "__glotterflySyntheticListener";
  const scope = globalThis as Record<string, unknown>;
  // Reinjection into the same document keeps the original listener
  // and its pending operation state; a navigated document is a new
  // script context with no pending operation, so a stale render for
  // the previous document is rejected there.
  if (scope[marker] === true) return;
  scope[marker] = true;

  const handle = createSyntheticPageHandler<HTMLElement>({
    document,
    runtimeId: browser.runtime.id,
    discover: () =>
      discoverReadableBlocks(document).filter(
        (element): element is HTMLElement => element instanceof HTMLElement,
      ),
    render: (element, text) => {
      renderTranslation(element, text, "bilingual");
    },
    restore: () => {
      restoreOriginals(document);
    },
    normalize: normalizeSourceText,
  });

  browser.runtime.onMessage.addListener((rawMessage, sender, sendResponse) => {
    const response = handle(rawMessage, sender);
    if (response !== undefined) sendResponse(response);
    return undefined;
  });
});
