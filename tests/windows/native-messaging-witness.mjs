/* global chrome */
// Isolated Windows native messaging witness. Test only, synthetic
// data only: it registers the disposable fixture host per user (HKCU)
// for the exact fixture extension ID, drives a real connectNative
// port in Playwright Chromium, and removes the registration again.
// It never touches a product manifest, a credential, or a provider.
//
// The browser here is Playwright Chromium, not Chrome stable. Chrome
// stable removed --load-extension in Chrome 137, so Chromium is the
// supported test path and its registry view is the Chromium key
// under HKCU, not the Google Chrome key the manual script writes.
import { Buffer } from "node:buffer";
import { spawn, spawnSync } from "node:child_process";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "@playwright/test";

const HOST_NAME = "dev.benbis.glotterfly.prototype";
const REGISTRY_KEY = `HKCU\\Software\\Chromium\\NativeMessagingHosts\\${HOST_NAME}`;
const ROOT = process.cwd();
const FIXTURE_DIR = join(ROOT, "tests", "fixtures", "native-messaging-extension");
const LAUNCHER = join(ROOT, "packages", "native-host", "scripts", "host-launcher.cmd");

function evidence(step, detail) {
  console.log(`EVIDENCE ${step} ${JSON.stringify(detail)}`);
}

function assert(condition, message) {
  if (!condition) throw new Error(`witness assertion failed: ${message}`);
}

function assertEqual(actual, expected, message) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`witness assertion failed: ${message}: got ${a}, want ${e}`);
}

async function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = globalThis.setTimeout(() => reject(new Error(`timed out: ${label}`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    globalThis.clearTimeout(timer);
  }
}

function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 30_000 });
  return {
    status: result.status,
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? "").trim(),
  };
}

function regQuery() {
  return run("reg.exe", ["query", REGISTRY_KEY, "/ve", "/reg:64"]);
}

function hostProcesses() {
  const script =
    "Get-CimInstance Win32_Process | " +
    "Where-Object { $_.CommandLine -like '*native-host*main.ts*' } | " +
    "Select-Object ProcessId, Name | ConvertTo-Json -Compress";
  const result = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);
  if (result.status !== 0 || result.stdout === "") return [];
  const parsed = JSON.parse(result.stdout);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function encodeFrame(message) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

// Direct transport check: spawn the candidate .cmd launcher exactly
// as the browser would, then verify the 4-byte little-endian length
// header against the UTF-8 body bytes for multilingual text.
async function directLauncherCheck(extensionId) {
  const origin = `chrome-extension://${extensionId}/`;
  const child = spawn(process.env.ComSpec ?? "cmd.exe", ["/c", LAUNCHER, origin], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });
  const frames = [];
  let buffer = Buffer.alloc(0);
  const frameWaiters = [];
  child.stdout.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 4) return;
      const length = buffer.readUInt32LE(0);
      if (buffer.length < 4 + length) return;
      const body = buffer.subarray(4, 4 + length);
      assertEqual(body.length, length, "length header matches body byte count");
      frames.push(JSON.parse(body.toString("utf8")));
      buffer = buffer.subarray(4 + length);
      for (const wake of frameWaiters.splice(0)) wake();
    }
  });
  async function waitFrames(count, label) {
    const deadline = Date.now() + 15_000;
    while (frames.length < count) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for frames: ${label}`);
      await Promise.race([new Promise((resolve) => frameWaiters.push(resolve)), delay(100)]);
    }
  }
  const segments = [
    { id: "fi", text: "Hyvää päivää, äiti ja isä." },
    { id: "ja", text: "こんにちは、世界。" },
    { id: "emoji", text: "Sateenkaari 🌈 ja perhonen 🦋" },
  ];
  child.stdin.write(
    encodeFrame({
      v: 1,
      id: "direct-hello",
      op: "hello",
      client: "glotterfly-fixture",
      protocol: 1,
    }),
  );
  await waitFrames(1, "direct hello");
  assertEqual(frames[0].event, "result", "direct hello result");
  assertEqual(frames[0].protocol, 1, "direct hello protocol");
  child.stdin.write(
    encodeFrame({
      v: 1,
      id: "direct-translate",
      op: "translate",
      targetLanguage: "fi",
      segments,
    }),
  );
  await waitFrames(1 + segments.length + 1, "direct translate");
  const chunks = frames.slice(1, 1 + segments.length);
  assertEqual(
    chunks.map((chunk) => chunk.segments[0].text),
    segments.map((segment) => `[fi] ${segment.text}`),
    "direct multilingual UTF-8 round trip",
  );
  assertEqual(frames.at(-1).event, "result", "direct translate terminal");
  assertEqual(stderr, "", "launcher stderr stays empty");
  child.stdin.end();
  const exitCode = await withTimeout(
    new Promise((resolve) => child.on("exit", resolve)),
    10_000,
    "direct launcher exit",
  );
  assertEqual(exitCode, 0, "direct launcher exits cleanly on stdin EOF");
  evidence("direct-launcher", {
    launcher: LAUNCHER,
    origin,
    hello: frames[0],
    chunkTexts: chunks.map((chunk) => chunk.segments[0].text),
    exitCode,
  });

  // A malformed caller origin is refused before any frame is read.
  const bad = spawn(
    process.env.ComSpec ?? "cmd.exe",
    ["/c", LAUNCHER, "https://example.invalid/"],
    {
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let badStdout = "";
  bad.stdout.on("data", (chunk) => {
    badStdout += chunk.toString("utf8");
  });
  bad.stdin.end();
  const badExit = await withTimeout(
    new Promise((resolve) => bad.on("exit", resolve)),
    10_000,
    "bad origin exit",
  );
  assertEqual(badExit, 2, "bad caller origin exits 2");
  assertEqual(badStdout, "", "bad caller origin emits nothing");
  evidence("direct-bad-origin", { exitCode: badExit, stdoutBytes: badStdout.length });
}

async function launchFixture(profileDir, extensionDir) {
  const context = await chromium.launchPersistentContext(profileDir, {
    channel: "chromium",
    headless: true,
    args: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
  });
  let [serviceWorker] = context.serviceWorkers();
  serviceWorker ??= await withTimeout(
    context.waitForEvent("serviceworker"),
    20_000,
    "fixture service worker",
  );
  const extensionId = serviceWorker.url().split("/")[2];
  assert(/^[a-p]{32}$/.test(extensionId), `fixture extension id shape: ${extensionId}`);
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  return { context, extensionId, page };
}

function sendFixture(page, message) {
  return page.evaluate(async (msg) => await chrome.runtime.sendMessage(msg), message);
}

async function main() {
  assert(process.platform === "win32", `witness runs on Windows only, got ${process.platform}`);
  evidence("environment", {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    runnerOs: process.env.RUNNER_OS ?? null,
    imageOs: process.env.ImageOS ?? null,
    chromiumExecutable: chromium.executablePath(),
    browserLabel: "Playwright Chromium, not Chrome stable",
  });

  const preexisting = regQuery();
  assert(
    preexisting.status !== 0,
    `refusing to overwrite a preexisting registration at ${REGISTRY_KEY}: ${preexisting.stdout}`,
  );
  evidence("registry-precheck", { key: REGISTRY_KEY, view: "HKCU 64-bit", present: false });

  const workDir = await mkdtemp(join(tmpdir(), "glotterfly-windows-witness-"));
  let context;
  let wrongContext;
  let registered = false;
  try {
    const fixture = await launchFixture(join(workDir, "profile"), FIXTURE_DIR);
    context = fixture.context;
    const { extensionId, page } = fixture;
    evidence("browser", {
      label: "Playwright Chromium, not Chrome stable",
      version: context.browser()?.version() ?? null,
      executable: chromium.executablePath(),
      extensionId,
    });

    await directLauncherCheck(extensionId);

    const manifestPath = join(workDir, `${HOST_NAME}.json`);
    await writeFile(
      manifestPath,
      `${JSON.stringify(
        {
          name: HOST_NAME,
          description: "Glotterfly native host witness (synthetic only)",
          path: LAUNCHER,
          type: "stdio",
          allowed_origins: [`chrome-extension://${extensionId}/`],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    const add = run("reg.exe", [
      "add",
      REGISTRY_KEY,
      "/ve",
      "/t",
      "REG_SZ",
      "/d",
      manifestPath,
      "/f",
      "/reg:64",
    ]);
    assertEqual(add.status, 0, `reg add succeeds: ${add.stderr}`);
    registered = true;
    const query = regQuery();
    assertEqual(query.status, 0, "reg query after add succeeds");
    assert(
      query.stdout.includes(manifestPath),
      `registry default value points at witness manifest: ${query.stdout}`,
    );
    evidence("registry-registered", {
      key: REGISTRY_KEY,
      view: "HKCU 64-bit",
      manifestPath,
      launcher: LAUNCHER,
      allowedOrigin: `chrome-extension://${extensionId}/`,
    });

    const hello = await withTimeout(sendFixture(page, { kind: "hello" }), 20_000, "hello");
    assertEqual(hello.event, "result", "browser hello result");
    assertEqual(hello.protocol, 1, "browser hello protocol");
    evidence("browser-hello", hello);

    const status = await withTimeout(sendFixture(page, { kind: "status" }), 20_000, "status");
    assertEqual(status.event, "result", "browser status result");
    assertEqual(status.signedIn, false, "browser status signed out");
    evidence("browser-status", status);

    const segments = [
      { id: "fi", text: "Hyvää päivää, äiti ja isä." },
      { id: "ja", text: "こんにちは、世界。" },
      { id: "emoji", text: "Sateenkaari 🌈 ja perhonen 🦋" },
    ];
    const translated = await withTimeout(
      sendFixture(page, { kind: "translate", segments }),
      20_000,
      "translate",
    );
    assertEqual(translated.reply.event, "result", "browser translate terminal");
    assertEqual(
      translated.chunks.map((chunk) => chunk.text),
      segments.map((segment) => `[fi] ${segment.text}`),
      "browser multilingual UTF-8 round trip",
    );
    evidence("browser-translate", translated);

    const running = hostProcesses();
    assert(running.length >= 1, "host process is running after browser launch");
    evidence("host-process", { processes: running });

    // Kill the host mid-request. The fixture must surface
    // outcome_unknown, nothing may respawn or replay on its own, and
    // only an explicit new request reconnects for hello and status.
    const many = Array.from({ length: 32 }, (_unused, index) => ({
      id: `seg-${index}`,
      text: `Synthetic segment ${index}.`,
    }));
    const pending = sendFixture(page, { kind: "translate", segments: many });
    await delay(250);
    const beforeKill = hostProcesses();
    assert(beforeKill.length >= 1, "host process present before kill");
    for (const proc of beforeKill) {
      run("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Stop-Process -Id ${proc.ProcessId} -Force`,
      ]);
    }
    const killed = await withTimeout(pending, 20_000, "killed translate reply");
    assertEqual(killed.reply.event, "error", "killed translate is an error");
    assertEqual(killed.reply.terminal, "outcome_unknown", "killed translate outcome unknown");
    assertEqual(killed.reply.code, "port_disconnected", "killed translate disconnect code");
    evidence("host-killed", {
      killedPids: beforeKill.map((proc) => proc.ProcessId),
      reply: killed,
    });

    await delay(1_500);
    assertEqual(hostProcesses().length, 0, "no host respawn or auto-replay after kill");
    evidence("no-auto-replay", { hostProcessesAfterWait: 0, waitedMs: 1_500 });

    const statusAfter = await withTimeout(
      sendFixture(page, { kind: "status" }),
      20_000,
      "status after kill",
    );
    assertEqual(statusAfter.event, "result", "explicit reconnect status result");
    assert(hostProcesses().length >= 1, "explicit reconnect relaunched the host");
    evidence("reconnect-status", statusAfter);

    // A different extension ID is denied by allowed_origins.
    const wrongDir = join(workDir, "wrong-extension");
    await cp(FIXTURE_DIR, wrongDir, { recursive: true });
    const wrong = await launchFixture(join(workDir, "wrong-profile"), wrongDir);
    wrongContext = wrong.context;
    assert(wrong.extensionId !== extensionId, "wrong fixture has a different extension id");
    const denied = await withTimeout(
      wrong.page.evaluate(
        async (hostName) =>
          await new Promise((resolve) => {
            const port = chrome.runtime.connectNative(hostName);
            let settled = false;
            port.onMessage.addListener((message) => {
              if (!settled) {
                settled = true;
                resolve({ received: message, error: null });
              }
            });
            port.onDisconnect.addListener(() => {
              if (!settled) {
                settled = true;
                resolve({
                  received: null,
                  error: chrome.runtime.lastError ? chrome.runtime.lastError.message : null,
                });
              }
            });
          }),
        HOST_NAME,
      ),
      20_000,
      "wrong extension denial",
    );
    assertEqual(denied.received, null, "wrong extension receives no host message");
    assert(
      typeof denied.error === "string" && /forbidden/i.test(denied.error),
      `wrong extension denied as forbidden, got: ${JSON.stringify(denied)}`,
    );
    evidence("wrong-extension-denied", { wrongExtensionId: wrong.extensionId, denied });
  } finally {
    if (wrongContext) await wrongContext.close().catch(() => undefined);
    if (context) await context.close().catch(() => undefined);
    if (registered) {
      const remove = run("reg.exe", ["delete", REGISTRY_KEY, "/f", "/reg:64"]);
      assertEqual(remove.status, 0, `reg delete succeeds: ${remove.stderr}`);
      const after = regQuery();
      assert(after.status !== 0, "registration absent after cleanup");
      evidence("registry-removed", { key: REGISTRY_KEY, view: "HKCU 64-bit", present: false });
    }
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
  evidence("witness-complete", { result: "pass" });
}

await main();
