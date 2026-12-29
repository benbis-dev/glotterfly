import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  listModels,
  OPENAI_MODELS_ENDPOINT,
  OPENAI_RESPONSES_ENDPOINT,
} from "../../packages/openai-transport/src/models";
import { streamResponse } from "../../packages/openai-transport/src/responses";

// Synthetic transport only. Production code always calls the fixed
// OpenAI endpoints; the fetchImpl seam below maps only those exact
// URLs onto a real loopback HTTP server, so the test keeps real
// fetch and SSE stream coverage without any live call, and throws on
// any other URL. Redirects must be refused so the access token (and,
// for responses, page text) is never resent to a redirect target.

interface SeenRequest {
  url: string;
  authorization: string | undefined;
  redirect: unknown;
}

interface ServerRequest {
  url: string | undefined;
  authorization: string | undefined;
  body: string;
}

const servers: ReturnType<typeof createServer>[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        }),
    ),
  );
});

async function fakeServer(
  handler: (url: string, response: ServerResponse) => void,
): Promise<{ baseUrl: string; requests: ServerRequest[] }> {
  const requests: ServerRequest[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      requests.push({
        url: request.url,
        authorization: request.headers.authorization,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      handler(request.url ?? "", response);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${String(port)}`, requests };
}

function loopbackFetch(baseUrl: string, seen: SeenRequest[]): typeof fetch {
  const routes = new Map([
    [OPENAI_MODELS_ENDPOINT, `${baseUrl}/v1/models`],
    [OPENAI_RESPONSES_ENDPOINT, `${baseUrl}/v1/responses`],
  ]);
  return (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers = init?.headers as Record<string, string> | undefined;
    seen.push({ url, authorization: headers?.["Authorization"], redirect: init?.redirect });
    const mapped = routes.get(url);
    if (mapped === undefined) {
      throw new Error(`Unexpected URL in synthetic transport: ${url}`);
    }
    return fetch(mapped, init);
  };
}

describe("synthetic OpenAI transport", () => {
  it("lists models and requires response.completed over real loopback HTTP/SSE", async () => {
    const { baseUrl, requests } = await fakeServer((url, response) => {
      if (url === "/v1/models") {
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ data: [{ id: "fake-model" }] }));
        return;
      }
      if (url === "/v1/responses") {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.write('data: {"type":"response.output_text.delta","delta":"Hei"}\n\n');
        response.write('data: {"type":"response.output_text.delta","delta":"!"}\n\n');
        response.end('data: {"type":"response.completed","response":{"id":"r1"}}\n\n');
        return;
      }
      response.statusCode = 404;
      response.end();
    });
    const seen: SeenRequest[] = [];
    const fetchImpl = loopbackFetch(baseUrl, seen);

    await expect(listModels({ accessToken: "test", fetchImpl })).resolves.toEqual(["fake-model"]);
    await expect(
      streamResponse(
        { accessToken: "test", fetchImpl },
        { model: "fake-model", input: [{ role: "user", content: "Translate Hello" }] },
      ),
    ).resolves.toMatchObject({ text: "Hei!" });

    expect(seen).toEqual([
      { url: OPENAI_MODELS_ENDPOINT, authorization: "Bearer test", redirect: "error" },
      { url: OPENAI_RESPONSES_ENDPOINT, authorization: "Bearer test", redirect: "error" },
    ]);
    expect(requests.map((request) => request.url)).toEqual(["/v1/models", "/v1/responses"]);
    expect(requests.map((request) => request.authorization)).toEqual([
      "Bearer test",
      "Bearer test",
    ]);
    expect(JSON.parse(requests[1]?.body ?? "{}")).toMatchObject({ store: false, stream: true });
  });

  it("refuses real 307 redirects on models and responses without a second request", async () => {
    const { baseUrl, requests } = await fakeServer((url, response) => {
      if (url === "/v1/models" || url === "/v1/responses") {
        response.writeHead(307, { Location: "/redirect-target" });
        response.end();
        return;
      }
      response.statusCode = 200;
      response.end("redirect target reached");
    });
    const seen: SeenRequest[] = [];
    const fetchImpl = loopbackFetch(baseUrl, seen);

    await expect(listModels({ accessToken: "test", fetchImpl })).rejects.toThrow();
    await expect(
      streamResponse(
        { accessToken: "test", fetchImpl },
        { model: "fake-model", input: [{ role: "user", content: "Translate Hello" }] },
      ),
    ).rejects.toThrow();

    expect(seen.map((request) => request.redirect)).toEqual(["error", "error"]);
    expect(requests.map((request) => request.url)).toEqual(["/v1/models", "/v1/responses"]);
  });
});
