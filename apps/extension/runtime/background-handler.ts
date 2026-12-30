import { parseRuntimeMessage, targetLanguageSchema } from "@glotterfly/protocol";
import {
  signInAndRespond,
  type OrchestratorDependencies,
  type SignInAndRespondInput,
} from "@glotterfly/orchestrator";

export interface RuntimeSender {
  id?: string;
  url?: string;
}

export interface InferenceRequest {
  text: string;
  targetLanguage: string;
}

export type RunInference = (request: InferenceRequest) => Promise<{ text: string }>;

export type RunSynthetic = (request: {
  tabId: number;
  targetLanguage: string;
}) => Promise<{ rendered: number }>;

export type RuntimeResponse =
  | { ok: true; version: string; synthetic: boolean }
  | { ok: true; text: string }
  | { ok: true; rendered: number }
  | { ok: true; stopped: boolean }
  | {
      ok: false;
      error:
        | "invalid_message"
        | "unauthorized_sender"
        | "auth_required"
        | "inference_failed"
        | "synthetic_unavailable"
        | "synthetic_cancelled"
        | "synthetic_failed";
    };

/**
 * Privileged background boundary. Page/content senders can ping, but
 * inference is reachable only from this extension's own pages and only
 * through the injected runner. Caller messages carry bounded text and a
 * target language, never a URL, model, token, or provider choice.
 */
export function createBackgroundHandler(options: {
  version: string;
  extensionId: string;
  runInference: RunInference;
  // Present only in the opted-in synthetic variant build. Absent in
  // the default build, where the synthetic pipeline is unreachable.
  runSynthetic?: RunSynthetic;
  // Stops the in-flight synthetic operation, if any. Present only
  // alongside runSynthetic in the synthetic variant build.
  stopSynthetic?: () => boolean;
}): (rawMessage: unknown, sender: RuntimeSender) => Promise<RuntimeResponse> {
  return async (rawMessage, sender) => {
    let message;
    try {
      message = parseRuntimeMessage(rawMessage);
    } catch {
      return { ok: false, error: "invalid_message" };
    }

    if (message.type === "glotterfly.ping") {
      return { ok: true, version: options.version, synthetic: options.runSynthetic !== undefined };
    }
    if (message.type === "synthetic.translatePage") {
      if (!isExtensionPageSender(sender, options.extensionId)) {
        return { ok: false, error: "unauthorized_sender" };
      }
      if (!options.runSynthetic) {
        return { ok: false, error: "synthetic_unavailable" };
      }
      try {
        const result = await options.runSynthetic({
          tabId: message.tabId,
          targetLanguage: message.targetLanguage,
        });
        return { ok: true, rendered: result.rendered };
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        return {
          ok: false,
          error: code === "cancelled" ? "synthetic_cancelled" : "synthetic_failed",
        };
      }
    }
    if (message.type === "translation.stop") {
      // User stop authority for the in-flight synthetic operation.
      // Extension pages only; in the default build there is no
      // synthetic operation, so nothing is stopped.
      if (!isExtensionPageSender(sender, options.extensionId)) {
        return { ok: false, error: "unauthorized_sender" };
      }
      return { ok: true, stopped: options.stopSynthetic?.() ?? false };
    }
    if (message.type !== "inference.respond") {
      return { ok: false, error: "invalid_message" };
    }
    if (!isExtensionPageSender(sender, options.extensionId)) {
      return { ok: false, error: "unauthorized_sender" };
    }
    try {
      const result = await options.runInference({
        text: message.text,
        targetLanguage: message.targetLanguage,
      });
      return { ok: true, text: result.text };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof AuthRequiredError ? "auth_required" : "inference_failed",
      };
    }
  };
}

export class AuthRequiredError extends Error {
  constructor() {
    super("Sign-in session is not available");
    this.name = "AuthRequiredError";
  }
}

type SessionInput = Omit<SignInAndRespondInput, "request">;

/**
 * Adapt the released orchestrator to the background runner. The session
 * provider is privileged background code, not message data. Returning
 * null keeps inference unreachable; no live auth or token storage is
 * introduced by this wiring.
 */
export function createOrchestratorRunner(
  getSession: () => Promise<SessionInput | null>,
  dependencies: OrchestratorDependencies = {},
): RunInference {
  return async ({ text, targetLanguage: rawTargetLanguage }) => {
    // Re-validate at the side-effect boundary: this value becomes part of
    // the model instructions, so only a canonical language tag may pass,
    // even if a caller bypassed runtime message parsing.
    const targetLanguage = targetLanguageSchema.parse(rawTargetLanguage);
    const session = await getSession();
    if (!session) throw new AuthRequiredError();
    const result = await signInAndRespond(
      {
        ...session,
        request: {
          instructions: `Translate the user text to ${targetLanguage}. Return only the translation.`,
          input: [{ role: "user", content: text }],
        },
      },
      dependencies,
    );
    return { text: result.text };
  };
}

function isExtensionPageSender(sender: RuntimeSender, extensionId: string): boolean {
  if (!extensionId || sender.id !== extensionId || !sender.url) return false;
  try {
    const url = new URL(sender.url);
    return (
      url.protocol === "chrome-extension:" &&
      url.hostname === extensionId &&
      !url.port &&
      !url.username &&
      !url.password &&
      (url.pathname === "/popup.html" || url.pathname === "/options.html")
    );
  } catch {
    return false;
  }
}
