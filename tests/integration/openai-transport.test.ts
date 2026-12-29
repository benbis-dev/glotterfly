import { describe, expect, it, vi } from "vitest";
import { listModels } from "../../packages/openai-transport/src/models";
import { streamResponse } from "../../packages/openai-transport/src/responses";

// Synthetic transport only: a fake fetch router pinned to the fixed
// OpenAI endpoints. Any other URL throws, so no live call can slip
// through, and both requests must refuse redirects so the access
// token (and, for responses, page text) is never resent elsewhere.
describe("synthetic OpenAI transport", () => {
  it("lists models and requires response.completed at the fixed endpoints", async () => {
    const seen: { url: string; authorization: string | undefined; redirect: unknown }[] = [];
    const fetchImpl = vi.fn<typeof fetch>((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers = init?.headers as Record<string, string> | undefined;
      seen.push({ url, authorization: headers?.["Authorization"], redirect: init?.redirect });
      if (url === "https://api.openai.com/v1/models") {
        return Promise.resolve(
          new Response(JSON.stringify({ data: [{ id: "fake-model" }] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      if (url === "https://api.openai.com/v1/responses") {
        return Promise.resolve(
          new Response(
            'data: {"type":"response.output_text.delta","delta":"Hei"}\n\n' +
              'data: {"type":"response.output_text.delta","delta":"!"}\n\n' +
              'data: {"type":"response.completed","response":{"id":"r1"}}\n\n',
            { status: 200, headers: { "Content-Type": "text/event-stream" } },
          ),
        );
      }
      throw new Error(`Unexpected URL in synthetic transport: ${url}`);
    });

    await expect(listModels({ accessToken: "test", fetchImpl })).resolves.toEqual(["fake-model"]);
    await expect(
      streamResponse(
        { accessToken: "test", fetchImpl },
        { model: "fake-model", input: [{ role: "user", content: "Translate Hello" }] },
      ),
    ).resolves.toMatchObject({ text: "Hei!" });
    expect(seen).toEqual([
      {
        url: "https://api.openai.com/v1/models",
        authorization: "Bearer test",
        redirect: "error",
      },
      {
        url: "https://api.openai.com/v1/responses",
        authorization: "Bearer test",
        redirect: "error",
      },
    ]);
  });
});
