import { z } from "zod";
import { DYNAMIC_AGENT_CLIENT_ID } from "./constants";
import type { AuthorizationTransaction } from "./transaction";

const callbackQuerySchema = z
  .object({
    code: z.string().min(1).optional(),
    state: z.string().min(1).optional(),
    client_id: z.string().min(1).optional(),
    // The provider may include granted scopes on the registration
    // callback. Accept and ignore them: granted scopes are read from
    // the token response, never trusted from the callback query.
    scope: z.string().min(1).optional(),
    error: z.string().min(1).optional(),
    error_description: z.string().optional(),
  })
  .strict();

export interface ParsedAuthorizationCallback {
  code: string;
  issuedClientId: string;
}

export function parseAuthorizationCallback(
  callbackUrl: string,
  transaction: AuthorizationTransaction,
): ParsedAuthorizationCallback {
  const url = new URL(callbackUrl);
  if (url.origin !== "null" && url.protocol !== "chrome-extension:") {
    throw new Error("OAuth callback must be handled by an extension page");
  }

  const entries = [...url.searchParams.entries()];
  if (new Set(entries.map(([key]) => key)).size !== entries.length) {
    throw new Error("OAuth callback has duplicate parameters");
  }
  const parsed = callbackQuerySchema.parse(Object.fromEntries(entries));
  // State binds the callback to this attempt, so it is validated
  // before any error text from the query is trusted or surfaced.
  if (!parsed.state || parsed.state !== transaction.state) throw new Error("OAuth state mismatch");
  if (parsed.error) {
    throw new Error(
      parsed.error_description ? `${parsed.error}: ${parsed.error_description}` : parsed.error,
    );
  }
  if (!parsed.code) throw new Error("OAuth callback is missing code");

  if (transaction.clientId === DYNAMIC_AGENT_CLIENT_ID) {
    if (!parsed.client_id || parsed.client_id === DYNAMIC_AGENT_CLIENT_ID) {
      throw new Error("First SIWC registration did not return an issued client_id");
    }
    return { code: parsed.code, issuedClientId: parsed.client_id };
  }

  if (parsed.client_id && parsed.client_id !== transaction.clientId) {
    throw new Error("Returning SIWC client_id changed unexpectedly");
  }

  return { code: parsed.code, issuedClientId: transaction.clientId };
}
