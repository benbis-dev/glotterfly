import { createBackgroundHandler, createOrchestratorRunner } from "../runtime/background-handler";

// No live sign-in session provider yet: inference stays unreachable
// until credential storage and browser navigation are separately
// approved. The orchestrator is wired only behind this privileged
// boundary and the strict runtime protocol.
const handler = createBackgroundHandler({
  version: browser.runtime.getManifest().version,
  extensionId: browser.runtime.id,
  runInference: createOrchestratorRunner(() => Promise.resolve(null)),
});

export default defineBackground(() => {
  browser.runtime.onMessage.addListener((rawMessage, sender, sendResponse) => {
    void handler(rawMessage, sender).then(sendResponse);
    return true;
  });
});
