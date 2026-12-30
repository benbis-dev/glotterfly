import { basename, dirname } from "node:path";
import { defineConfig } from "wxt";

const customOutputDir = process.env.GLOTTERFLY_OUT_DIR?.trim();
// Explicitly opted-in synthetic variant only. The default build is
// unchanged and does not request nativeMessaging. The synthetic
// build is named as such so it can never be mistaken for, or
// shipped as, the product extension; it talks only to the fake
// native companion and holds no credential.
const syntheticNative = process.env.GLOTTERFLY_SYNTHETIC_NATIVE === "1";

const outputConfig = customOutputDir
  ? {
      // Make the requested path the extension root itself rather than
      // producing <requested>/chrome-mv3/.
      outDir: dirname(customOutputDir),
      outDirTemplate: basename(customOutputDir),
    }
  : {};

export default defineConfig({
  ...outputConfig,
  // Compile-time flag so the default bundle contains no synthetic
  // native client code at all, not merely an unreachable one.
  vite: () => ({
    define: {
      __GLOTTERFLY_SYNTHETIC_NATIVE__: JSON.stringify(syntheticNative),
    },
  }),
  manifestVersion: 3,
  manifest: {
    name: syntheticNative ? "Glotterfly Synthetic" : "Glotterfly",
    short_name: syntheticNative ? "Glotterfly Synthetic" : "Glotterfly",
    description: "Translate webpages directly with your eligible ChatGPT plan.",
    permissions: syntheticNative
      ? ["activeTab", "storage", "scripting", "declarativeNetRequest", "nativeMessaging"]
      : ["activeTab", "storage", "scripting", "declarativeNetRequest"],
    host_permissions: [
      "http://127.0.0.1/*",
      "https://auth.openai.com/*",
      "https://api.openai.com/*",
    ],
    incognito: "not_allowed",
    action: {
      default_title: "Glotterfly",
    },
    web_accessible_resources: [
      {
        resources: ["oauth-callback.html"],
        matches: ["http://127.0.0.1/*", "https://auth.openai.com/*"],
      },
    ],
  },
});
