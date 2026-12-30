import { createBackgroundHandler, createOrchestratorRunner } from "../runtime/background-handler";
import { createSyntheticNativeTranslator } from "../runtime/native-client";
import { createSyntheticPipeline } from "../runtime/synthetic-pipeline";

// No live sign-in session provider yet: inference stays unreachable
// until credential storage and browser navigation are separately
// approved. The orchestrator is wired only behind this privileged
// boundary and the strict runtime protocol.
//
// The synthetic native pipeline exists only when the built manifest
// carries nativeMessaging, which only the explicitly opted-in
// synthetic variant build requests (GLOTTERFLY_SYNTHETIC_NATIVE=1).
// The default build has no such permission, constructs no native
// client, and answers synthetic requests as unavailable. The fake
// companion holds no credential and makes no provider call.
declare const __GLOTTERFLY_SYNTHETIC_NATIVE__: boolean;

const manifest = browser.runtime.getManifest();
const syntheticEnabled =
  __GLOTTERFLY_SYNTHETIC_NATIVE__ && (manifest.permissions ?? []).includes("nativeMessaging");

// Frame 0 is the top frame. Injection targets it, and every
// collect, render and invalidate message is pinned to both it and
// the exact documentId the injection landed in. Frame alone is not
// enough: the activeTab grant can survive a same-origin navigation,
// so a tab that navigates between injection and collect would
// otherwise deliver the operation to a replacement document with an
// earlier listener. Each operation also carries its own id, so a
// result can only render into the exact document and batch it was
// collected from, never a subframe, a navigated replacement
// document or a later operation in the same tab. No permission
// beyond the existing activeTab/scripting pair is needed for
// documentId targeting.
const TOP_FRAME_ID = 0;

const syntheticPipeline = syntheticEnabled
  ? createSyntheticPipeline({
      injectPageScript: async (tabId) => {
        const results = await browser.scripting.executeScript({
          target: { tabId, frameIds: [TOP_FRAME_ID] },
          files: ["/page-translate.js"],
        });
        const [result] = results;
        if (
          results.length !== 1 ||
          result?.frameId !== TOP_FRAME_ID ||
          typeof result.documentId !== "string" ||
          result.documentId.length === 0
        ) {
          // Fail closed: without the exact injected document there
          // is nothing safe to pin the operation to.
          throw new Error("Injection returned no document id.");
        }
        return result.documentId;
      },
      collectSegments: (tabId, documentId, operationId) =>
        browser.tabs.sendMessage(
          tabId,
          { type: "synthetic.collect", operationId },
          { frameId: TOP_FRAME_ID, documentId },
        ),
      translate: createSyntheticNativeTranslator({
        connectNative: (hostName) => browser.runtime.connectNative(hostName),
      }),
      renderSegments: (tabId, documentId, operationId, segments) =>
        browser.tabs.sendMessage(
          tabId,
          { type: "synthetic.render", operationId, segments },
          { frameId: TOP_FRAME_ID, documentId },
        ),
      invalidate: (tabId, documentId, operationId) =>
        browser.tabs.sendMessage(
          tabId,
          { type: "synthetic.invalidate", operationId },
          { frameId: TOP_FRAME_ID, documentId },
        ),
    })
  : undefined;

const handler = createBackgroundHandler({
  version: manifest.version,
  extensionId: browser.runtime.id,
  runInference: createOrchestratorRunner(() => Promise.resolve(null)),
  ...(syntheticPipeline
    ? { runSynthetic: syntheticPipeline.run, stopSynthetic: syntheticPipeline.stop }
    : {}),
});

export default defineBackground(() => {
  browser.runtime.onMessage.addListener((rawMessage, sender, sendResponse) => {
    void handler(rawMessage, sender).then(sendResponse);
    return true;
  });
});
