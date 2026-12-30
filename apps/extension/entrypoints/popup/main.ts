const status = document.querySelector<HTMLParagraphElement>("#status");
const inspectButton = document.querySelector<HTMLButtonElement>("#inspect-page");
const languageSelect = document.querySelector<HTMLSelectElement>("#target-language");

// The synthetic variant is a separate opted-in build whose manifest
// carries nativeMessaging. The background reports it on ping; the
// default build never does, and this popup then behaves exactly as
// before. Synthetic translation is fake companion output only.
let synthetic = false;
let syntheticRunning = false;

async function loadSettings(): Promise<void> {
  const stored = await browser.storage.local.get("targetLanguage");
  const targetLanguage = stored.targetLanguage;
  if (typeof targetLanguage === "string" && languageSelect) {
    languageSelect.value = targetLanguage;
  }
}

async function loadSynthetic(): Promise<void> {
  try {
    const reply: { ok?: unknown; synthetic?: unknown } | undefined =
      await browser.runtime.sendMessage({ type: "glotterfly.ping" });
    synthetic = reply?.ok === true && reply.synthetic === true;
  } catch {
    synthetic = false;
  }
  if (synthetic) {
    if (inspectButton) inspectButton.textContent = "Translate this page (synthetic)";
    if (status) status.textContent = "Synthetic build. Fake companion only, no sign-in.";
  }
}

languageSelect?.addEventListener("change", () => {
  void browser.storage.local.set({ targetLanguage: languageSelect.value });
});

inspectButton?.addEventListener("click", () => {
  void (async () => {
    if (syntheticRunning) {
      // The same button stops the in-flight operation. The
      // background aborts only that operation, disconnects its
      // native port and invalidates the collected batch, so no
      // late result can render. A later click is a fresh action.
      if (status) status.textContent = "Stopping the synthetic translation...";
      try {
        await browser.runtime.sendMessage({ type: "translation.stop" });
      } catch {
        if (status) status.textContent = "Stop could not be sent.";
      }
      return;
    }
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (tab?.id === undefined) {
      if (status) status.textContent = "No active tab is available.";
      return;
    }

    if (synthetic) {
      syntheticRunning = true;
      inspectButton.textContent = "Stop synthetic translation";
      if (status) status.textContent = "Translating with the fake companion...";
      try {
        const reply = await browser.runtime.sendMessage<
          { type: string; tabId: number; targetLanguage: string },
          { ok?: unknown; rendered?: unknown; error?: unknown } | undefined
        >({
          type: "synthetic.translatePage",
          tabId: tab.id,
          targetLanguage: languageSelect?.value ?? "fi-FI",
        });
        if (status) {
          status.textContent =
            reply?.ok === true && typeof reply.rendered === "number"
              ? `Synthetic translation rendered for ${String(reply.rendered)} blocks.`
              : reply?.error === "synthetic_cancelled"
                ? "Synthetic translation stopped. Nothing was rendered or resent."
                : "Synthetic translation failed. Nothing was resent.";
        }
      } catch {
        if (status) status.textContent = "Synthetic translation failed. Nothing was resent.";
      } finally {
        syntheticRunning = false;
        inspectButton.textContent = "Translate this page (synthetic)";
      }
      return;
    }

    try {
      await browser.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["/page-translate.js"],
      });
      if (status)
        status.textContent = "Page access granted for this tab. Translation is not enabled yet.";
    } catch {
      if (status) status.textContent = "This page cannot be accessed by the extension.";
    }
  })();
});

void loadSettings();
void loadSynthetic();
