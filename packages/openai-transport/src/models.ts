import { z } from "zod";
import { errorFromResponse } from "./errors";

const modelsResponseSchema = z.looseObject({
  data: z.array(z.looseObject({ id: z.string().min(1) })),
});

export interface OpenAIClientOptions {
  accessToken: string;
  fetchImpl?: typeof fetch;
}

// Fixed in the privileged runtime: callers and page-controlled messages
// must never supply the API base URL.
export const OPENAI_MODELS_ENDPOINT = "https://api.openai.com/v1/models";
export const OPENAI_RESPONSES_ENDPOINT = "https://api.openai.com/v1/responses";

export async function listModels(
  options: OpenAIClientOptions,
  signal?: AbortSignal,
): Promise<string[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(OPENAI_MODELS_ENDPOINT, {
    headers: { Authorization: `Bearer ${options.accessToken}` },
    // Never follow a redirect carrying the access token.
    redirect: "error",
    ...(signal !== undefined ? { signal } : {}),
  });
  if (!response.ok) throw await errorFromResponse(response);
  return modelsResponseSchema.parse(await response.json()).data.map((model) => model.id);
}
