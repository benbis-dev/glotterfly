import { chromium, expect, test, type Worker } from "@playwright/test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import {
  installLoopbackIntercept,
  removeLoopbackIntercept,
  type DnrApi,
} from "../../packages/auth-siwc/src/dnr";
import { OAUTH_RULE_ID } from "../../packages/auth-siwc/src/constants";

const extensionPath = join(process.cwd(), "apps/extension/.output/chrome-mv3");

interface SessionRule {
  id: number;
}

interface ChromeGlobal {
  chrome: {
    declarativeNetRequest: {
      isRegexSupported: DnrApi["isRegexSupported"];
      updateSessionRules: DnrApi["updateSessionRules"];
      getSessionRules(): Promise<SessionRule[]>;
    };
  };
}

function dnrApiFor(serviceWorker: Worker): DnrApi {
  return {
    isRegexSupported: (input) =>
      serviceWorker.evaluate(async (arg) => {
        const api = (globalThis as unknown as ChromeGlobal).chrome.declarativeNetRequest;
        return api.isRegexSupported(arg);
      }, input),
    updateSessionRules: (input) =>
      serviceWorker.evaluate(async (arg) => {
        const api = (globalThis as unknown as ChromeGlobal).chrome.declarativeNetRequest;
        await api.updateSessionRules(arg);
      }, input),
  };
}

async function sessionRuleIds(serviceWorker: Worker): Promise<number[]> {
  return serviceWorker.evaluate(async () => {
    const api = (globalThis as unknown as ChromeGlobal).chrome.declarativeNetRequest;
    const rules = await api.getSessionRules();
    return rules.map((rule) => rule.id);
  });
}

interface LoopbackServer {
  port: number;
  paths: string[];
  close(): Promise<void>;
}

async function startLoopbackServer(): Promise<LoopbackServer> {
  const paths: string[] = [];
  const server: Server = createServer((request, response) => {
    paths.push(request.url ?? "");
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<!doctype html><title>loopback</title><h1>loopback server</h1>");
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  return {
    port: address.port,
    paths,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      }),
  };
}

test("redirects only the exact loopback callback to the extension page", async () => {
  const callbackServer = await startLoopbackServer();
  const otherServer = await startLoopbackServer();
  const context = await chromium.launchPersistentContext("", {
    channel: "chromium",
    headless: true,
    args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`],
  });
  try {
    let [serviceWorker] = context.serviceWorkers();
    serviceWorker ??= await context.waitForEvent("serviceworker");
    const extensionId = new URL(serviceWorker.url()).host;
    const dnr = dnrApiFor(serviceWorker);

    await installLoopbackIntercept(
      dnr,
      callbackServer.port,
      `chrome-extension://${extensionId}/oauth-callback.html`,
    );
    expect(await sessionRuleIds(serviceWorker)).toContain(OAUTH_RULE_ID);

    const page = await context.newPage();
    const fakeQuery = "code=fake-code&state=fake-state&client_id=fake-client";

    // Wrong port: the same path on another loopback port is not redirected.
    await page.goto(`http://127.0.0.1:${String(otherServer.port)}/auth/callback?${fakeQuery}`);
    await expect(page.getByRole("heading", { name: "loopback server" })).toBeVisible();
    expect(new URL(page.url()).port).toBe(String(otherServer.port));

    // Wrong path: another path on the callback port is not redirected.
    await page.goto(`http://127.0.0.1:${String(callbackServer.port)}/other?${fakeQuery}`);
    await expect(page.getByRole("heading", { name: "loopback server" })).toBeVisible();
    expect(new URL(page.url()).pathname).toBe("/other");

    // Wrong case: the callback path in another case is not redirected.
    await page.goto(`http://127.0.0.1:${String(callbackServer.port)}/auth/CALLBACK?${fakeQuery}`);
    await expect(page.getByRole("heading", { name: "loopback server" })).toBeVisible();
    expect(new URL(page.url()).pathname).toBe("/auth/CALLBACK");

    // Exact callback: redirected to the extension page, query preserved,
    // and the loopback server never sees the callback request.
    await page.goto(`http://127.0.0.1:${String(callbackServer.port)}/auth/callback?${fakeQuery}`);
    const redirected = new URL(page.url());
    expect(redirected.protocol).toBe("chrome-extension:");
    expect(redirected.host).toBe(extensionId);
    expect(redirected.pathname).toBe("/oauth-callback.html");
    expect(redirected.searchParams.get("code")).toBe("fake-code");
    expect(redirected.searchParams.get("state")).toBe("fake-state");
    expect(redirected.searchParams.get("client_id")).toBe("fake-client");
    await expect(page.getByRole("heading", { name: "Glotterfly" })).toBeVisible();
    expect(callbackServer.paths.some((path) => path.startsWith("/auth/callback"))).toBe(false);

    // Cleanup: removing the intercept drops the session rule and the exact
    // callback reaches the loopback server again.
    await removeLoopbackIntercept(dnr);
    expect(await sessionRuleIds(serviceWorker)).not.toContain(OAUTH_RULE_ID);
    await page.goto(`http://127.0.0.1:${String(callbackServer.port)}/auth/callback?${fakeQuery}`);
    await expect(page.getByRole("heading", { name: "loopback server" })).toBeVisible();
    expect(new URL(page.url()).port).toBe(String(callbackServer.port));
  } finally {
    await context.close();
    await callbackServer.close();
    await otherServer.close();
  }
});
