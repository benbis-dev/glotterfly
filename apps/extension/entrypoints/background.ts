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

// Frame 0 is the top frame. Injection and every collect, render and
// invalidate message are pinned to it, and each operation carries
// its own id, so a result can only render into the exact document
// and batch it was collected from, never a subframe, a navigated
// replacement document or a later operation in the same tab.
const TOP_FRAME_ID = 0;

const syntheticPipeline = syntheticEnabled
  ? createSyntheticPipeline({
      injectPageScript: async (tabId) => {
        await browser.scripting.executeScript({
          target: { tabId, frameIds: [TOP_FRAME_ID] },
          files: ["/page-translate.js"],
        });
      },
      collectSegments: (tabId, operationId) =>
        browser.tabs.sendMessage(
          tabId,
          { type: "synthetic.collect", operationId },
          { frameId: TOP_FRAME_ID },
        ),
      translate: createSyntheticNativeTranslator({
        connectNative: (hostName) => browser.runtime.connectNative(hostName),
      }),
      renderSegments: (tabId, operationId, segments) =>
        browser.tabs.sendMessage(
          tabId,
          { type: "synthetic.render", operationId, segments },
          { frameId: TOP_FRAME_ID },
        ),
      invalidate: (tabId, operationId) =>
        browser.tabs.sendMessage(
          tabId,
          { type: "synthetic.invalidate", operationId },
          { frameId: TOP_FRAME_ID },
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
