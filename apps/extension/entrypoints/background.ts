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

const runSynthetic = syntheticEnabled
  ? createSyntheticPipeline({
      injectPageScript: async (tabId) => {
        await browser.scripting.executeScript({
          target: { tabId },
          files: ["/page-translate.js"],
        });
      },
      collectSegments: (tabId) => browser.tabs.sendMessage(tabId, { type: "synthetic.collect" }),
      translate: createSyntheticNativeTranslator({
        connectNative: (hostName) => browser.runtime.connectNative(hostName),
      }),
      renderSegments: (tabId, segments) =>
        browser.tabs.sendMessage(tabId, { type: "synthetic.render", segments }),
    })
  : undefined;

const handler = createBackgroundHandler({
  version: manifest.version,
  extensionId: browser.runtime.id,
  runInference: createOrchestratorRunner(() => Promise.resolve(null)),
  ...(runSynthetic ? { runSynthetic } : {}),
});

export default defineBackground(() => {
  browser.runtime.onMessage.addListener((rawMessage, sender, sendResponse) => {
    void handler(rawMessage, sender).then(sendResponse);
    return true;
  });
});
