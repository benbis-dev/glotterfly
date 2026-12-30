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
import { join, win32 } from "node:path";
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

function run(command, args, env) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    timeout: 30_000,
    env: env ? { ...process.env, ...env } : process.env,
  });
  return {
    status: result.status,
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? "").trim(),
    error: result.error ? result.error.message : null,
  };
}

// Exact registry key state via .NET, 64-bit HKCU view. A nonzero
// reg.exe exit is not proof of absence: a key without a default
// value, or an access failure, also exits nonzero, and deleting
// after reg add /f could then remove a preexisting registration.
// OpenSubKey returns null only when the exact key is absent and
// throws on access failure, so every error here fails closed.
function registryState() {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "try {",
    "  $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey(" +
      "[Microsoft.Win32.RegistryHive]::CurrentUser, " +
      "[Microsoft.Win32.RegistryView]::Registry64)",
    "  try {",
    "    $key = $base.OpenSubKey($env:GLOTTERFLY_WITNESS_REGISTRY_SUBKEY, $false)",
    "    if ($null -eq $key) {",
    "      ConvertTo-Json -InputObject @{ exists = $false; defaultValue = $null } -Compress",
    "    } else {",
    "      try {",
    "        $value = $key.GetValue('', $null)",
    "        ConvertTo-Json -InputObject @{ exists = $true; defaultValue = $value } -Compress",
    "      } finally { $key.Dispose() }",
    "    }",
    "  } finally { $base.Dispose() }",
    "} catch {",
    "  [Console]::Error.WriteLine($_.Exception.Message)",
    "  exit 1",
    "}",
  ].join("\n");
  const result = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    GLOTTERFLY_WITNESS_REGISTRY_SUBKEY: `Software\\Chromium\\NativeMessagingHosts\\${HOST_NAME}`,
  });
  assert(
    result.error === null && result.status === 0 && result.stdout !== "",
    `registry state query failed closed: status=${result.status} ` +
      `error=${result.error} stderr=${result.stderr}`,
  );
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new Error(`registry state query returned unparseable output: ${result.stdout}`);
  }
  assert(
    parsed !== null &&
      typeof parsed === "object" &&
      typeof parsed.exists === "boolean" &&
      (parsed.defaultValue === null || typeof parsed.defaultValue === "string"),
    `registry state query returned unexpected shape: ${result.stdout}`,
  );
  return parsed;
}

// The launcher invokes node "%~dp0..\src\main.ts", so
// Win32_Process.CommandLine records that raw spelling with
// scripts\.. still in it, not the canonical path Node resolves.
// Match either spelling, but only as an exact argument: a longer
// path that merely contains the entry, or a different origin,
// must not count as this checkout's host. Windows paths compare
// case-insensitively; the extension origin compares exactly.
function hostEntryCandidates(root = ROOT) {
  const trimmed = root.replace(/[\\/]+$/, "");
  return [
    win32.join(trimmed, "packages", "native-host", "src", "main.ts"),
    `${trimmed}\\packages\\native-host\\scripts\\..\\src\\main.ts`,
  ];
}

function containsExactArgument(commandLine, argument, caseInsensitive) {
  const haystack = caseInsensitive ? commandLine.toLowerCase() : commandLine;
  const needle = caseInsensitive ? argument.toLowerCase() : argument;
  if (haystack.includes(`"${needle}"`)) return true;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    const before = index === 0 ? "" : haystack[index - 1];
    const after = haystack[index + needle.length] ?? "";
    if ((before === "" || /\s/.test(before)) && (after === "" || /\s/.test(after))) return true;
    index = haystack.indexOf(needle, index + 1);
  }
  return false;
}

function isExactHostCommandLine(commandLine, extensionId, root = ROOT) {
  return (
    hostEntryCandidates(root).some((entry) => containsExactArgument(commandLine, entry, true)) &&
    containsExactArgument(commandLine, `chrome-extension://${extensionId}/`, false)
  );
}

// Offline input control for the matcher above, with the literal
// command line shape the launcher produces. It runs before the
// platform gate in main, so it can be exercised without Windows.
function assertHostCommandLineControls() {
  const root = String.raw`D:\a\glotterfly\glotterfly`;
  const extensionId = "abcdefghijklmnopabcdefghijklmnop";
  const origin = `chrome-extension://${extensionId}/`;
  const [canonical, raw] = hostEntryCandidates(root);
  const cases = [
    [`node "${raw}" ${origin}`, true, "raw launcher spelling"],
    [`node "${canonical}" "${origin}"`, true, "canonical spelling"],
    [`node "${raw.toUpperCase()}" ${origin}`, true, "case-insensitive path"],
    [`node "${raw}.bak" ${origin}`, false, "entry suffix"],
    [`node "x${canonical}" ${origin}`, false, "entry prefix"],
    [`node "${canonical}" ${origin}extra`, false, "origin suffix"],
    [`node "${canonical}" chrome-extension://${"p".repeat(32)}/`, false, "different origin"],
    [`node "${canonical}" ${origin.toUpperCase()}`, false, "origin case"],
  ];
  for (const [commandLine, expected, label] of cases) {
    assertEqual(
      isExactHostCommandLine(commandLine, extensionId, root),
      expected,
      `host command line control: ${label}`,
    );
  }
  evidence("host-command-line-controls", { cases: cases.length, raw, canonical });
}

// Exact host processes for this checkout and this fixture origin
// only. The entry paths and origin travel in the environment, not
// on the collector command line, and the collector is
// powershell.exe, so it can never match its own node.exe filter.
// The collector narrows by substring; the exact-argument filter
// below discards near misses it returns. Any query, parse or
// shape failure throws: an empty list means the query succeeded
// and found no exact host, never that the query failed.
function hostProcesses(extensionId) {
  const [canonicalEntry, rawEntry] = hostEntryCandidates();
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "try {",
    "  $found = @(Get-CimInstance Win32_Process -Filter \"Name = 'node.exe'\" " +
      "-ErrorAction Stop | Where-Object {",
    "    $null -ne $_.CommandLine -and " +
      "($_.CommandLine.IndexOf($env:GLOTTERFLY_WITNESS_HOST_ENTRY_CANONICAL, " +
      "[System.StringComparison]::OrdinalIgnoreCase) -ge 0 -or " +
      "$_.CommandLine.IndexOf($env:GLOTTERFLY_WITNESS_HOST_ENTRY_RAW, " +
      "[System.StringComparison]::OrdinalIgnoreCase) -ge 0) -and " +
      "$_.CommandLine.Contains($env:GLOTTERFLY_WITNESS_HOST_ORIGIN)",
    "  } | Select-Object ProcessId, Name, CommandLine)",
    "  ConvertTo-Json -InputObject $found -Compress",
    "} catch {",
    "  [Console]::Error.WriteLine($_.Exception.Message)",
    "  exit 1",
    "}",
  ].join("\n");
  const result = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    GLOTTERFLY_WITNESS_HOST_ENTRY_CANONICAL: canonicalEntry,
    GLOTTERFLY_WITNESS_HOST_ENTRY_RAW: rawEntry,
    GLOTTERFLY_WITNESS_HOST_ORIGIN: `chrome-extension://${extensionId}/`,
  });
  assert(
    result.error === null && result.status === 0 && result.stdout !== "",
    `host process query failed closed: status=${result.status} ` +
      `error=${result.error} stderr=${result.stderr}`,
  );
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new Error(`host process query returned unparseable output: ${result.stdout}`);
  }
  assert(Array.isArray(parsed), `host process query returned non-array: ${result.stdout}`);
  for (const proc of parsed) {
    assert(
      proc !== null &&
        typeof proc === "object" &&
        Number.isInteger(proc.ProcessId) &&
        proc.ProcessId > 0 &&
        proc.Name === "node.exe" &&
        typeof proc.CommandLine === "string",
      `host process query returned unexpected entry: ${JSON.stringify(proc)}`,
    );
  }
  return parsed.filter((proc) => isExactHostCommandLine(proc.CommandLine, extensionId));
}

function encodeFrame(message) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

// Binary length-prefix sentinel: pad synthetic segment text so
// both the request body and the first response chunk body have
// low length byte 0x0A, the byte Windows text-mode CRLF
// translation would corrupt in either direction. The first
// segment sets the chunk length; the second segment shifts the
// request length independently of that chunk. Padding lengths
// are solved from the actual JSON byte lengths, not hard-coded.
function lfLengthPrefixExchange() {
  const jsonByteLength = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");
  const padToLfLowByte = (baseLength) => (0x0a - (baseLength % 256) + 256) % 256;
  const expectedChunk = (firstText) => ({
    v: 1,
    id: "direct-lf-length",
    event: "chunk",
    seq: 0,
    segments: [{ id: "lf-first", text: `[fi] ${firstText}` }],
  });
  const request = (firstText, secondText) => ({
    v: 1,
    id: "direct-lf-length",
    op: "translate",
    targetLanguage: "fi",
    segments: [
      { id: "lf-first", text: firstText },
      { id: "lf-second", text: secondText },
    ],
  });
  const firstText = "x".repeat(1 + padToLfLowByte(jsonByteLength(expectedChunk("x"))));
  const secondText = "y".repeat(1 + padToLfLowByte(jsonByteLength(request(firstText, "y"))));
  return {
    firstText,
    secondText,
    expectedChunk: expectedChunk(firstText),
    requestFrame: encodeFrame(request(firstText, secondText)),
  };
}

function assertLfLengthPrefixControls() {
  const exchange = lfLengthPrefixExchange();
  assertEqual(exchange.requestFrame[0], 0x0a, "request length header low byte is 0x0A");
  assertEqual(
    Buffer.byteLength(JSON.stringify(exchange.expectedChunk), "utf8") % 256,
    0x0a,
    "expected chunk length low byte is 0x0A",
  );
  evidence("lf-length-prefix-controls", {
    requestLength: exchange.requestFrame.length - 4,
    requestHeader: [...exchange.requestFrame.subarray(0, 4)],
    expectedChunkLength: Buffer.byteLength(JSON.stringify(exchange.expectedChunk), "utf8"),
    firstSegmentChars: exchange.firstText.length,
    secondSegmentChars: exchange.secondText.length,
  });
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
  const rawFrames = [];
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
      rawFrames.push({ header: [...buffer.subarray(0, 4)], length });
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

  const lf = lfLengthPrefixExchange();
  const lfFrameIndex = frames.length;
  assertEqual(lf.requestFrame[0], 0x0a, "request length header low byte is 0x0A");
  child.stdin.write(lf.requestFrame);
  await waitFrames(lfFrameIndex + 3, "direct LF length prefix");
  const lfChunkFrame = rawFrames[lfFrameIndex];
  assertEqual(lfChunkFrame.header[0], 0x0a, "response chunk length header low byte is 0x0A");
  assertEqual(
    lfChunkFrame.length,
    Buffer.byteLength(JSON.stringify(lf.expectedChunk), "utf8"),
    "response chunk length matches expected chunk bytes",
  );
  assertEqual(frames[lfFrameIndex], lf.expectedChunk, "LF length prefix chunk survives exactly");
  assertEqual(
    frames[lfFrameIndex + 1].segments,
    [{ id: "lf-second", text: `[fi] ${lf.secondText}` }],
    "LF length prefix second chunk survives exactly",
  );
  assertEqual(frames[lfFrameIndex + 2].event, "result", "LF length prefix terminal");
  evidence("direct-lf-length-prefix", {
    requestLength: lf.requestFrame.length - 4,
    requestHeader: [...lf.requestFrame.subarray(0, 4)],
    responseChunkLength: lfChunkFrame.length,
    responseChunkHeader: lfChunkFrame.header,
    firstSegmentChars: lf.firstText.length,
    secondSegmentChars: lf.secondText.length,
  });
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
  assertHostCommandLineControls();
  assertLfLengthPrefixControls();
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

  const preexisting = registryState();
  assert(
    preexisting.exists === false,
    `refusing to overwrite a preexisting registration at ${REGISTRY_KEY}: ` +
      JSON.stringify(preexisting),
  );
  evidence("registry-precheck", { key: REGISTRY_KEY, view: "HKCU 64-bit", present: false });

  const workDir = await mkdtemp(join(tmpdir(), "glotterfly-windows-witness-"));
  let context;
  let wrongContext;
  let registered = false;
  let manifestPath = null;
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

    manifestPath = join(workDir, `${HOST_NAME}.json`);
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
    const afterAdd = registryState();
    assertEqual(afterAdd.exists, true, "registry key exists after add");
    assertEqual(
      afterAdd.defaultValue,
      manifestPath,
      "registry default value is exactly the witness manifest",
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

    const running = hostProcesses(extensionId);
    assertEqual(running.length, 1, "exactly one exact host process after browser launch");
    evidence("host-process", { processes: running });

    // Kill the host mid-request. Capture the precise PID before
    // sending, synchronise on the actual first chunk arriving in
    // the fixture page, then kill that one PID directly with
    // taskkill. No fresh process query and no PowerShell startup
    // sits between first chunk and kill, so the 32 segment fake
    // translation (about 25 ms per segment) cannot complete first:
    // at first chunk roughly 31 segments remain. The fixture must
    // surface outcome_unknown, nothing may respawn or replay on
    // its own, and only an explicit new request reconnects.
    const hostPid = running[0].ProcessId;
    const many = Array.from({ length: 32 }, (_unused, index) => ({
      id: `seg-${index}`,
      text: `Synthetic segment ${index}.`,
    }));
    await page.evaluate((segments) => {
      const state = { chunks: [], terminal: null };
      globalThis.__glotterflyWitness = state;
      const port = chrome.runtime.connect({ name: "fixture-observe" });
      port.onMessage.addListener((message) => {
        if (message.event === "chunk") state.chunks.push(message);
        if (message.event === "result" || message.event === "error") {
          state.terminal = message;
        }
      });
      port.postMessage({ kind: "translate", segments });
    }, many);
    const readObserved = () =>
      page.evaluate(() => {
        const state = globalThis.__glotterflyWitness;
        return { chunkCount: state.chunks.length, terminal: state.terminal };
      });
    let observed = await readObserved();
    const chunkDeadline = Date.now() + 20_000;
    while (observed.chunkCount < 1 && observed.terminal === null) {
      assert(Date.now() < chunkDeadline, "timed out waiting for first translate chunk");
      await delay(10);
      observed = await readObserved();
    }
    assert(
      observed.chunkCount >= 1 && observed.chunkCount < many.length,
      `first chunk witnessed before kill, got ${observed.chunkCount} of ${many.length}`,
    );
    assertEqual(observed.terminal, null, "no terminal reply before kill");
    const chunksBeforeKill = observed.chunkCount;
    const kill = run("taskkill.exe", ["/PID", String(hostPid), "/F"]);
    assertEqual(kill.status, 0, `taskkill exact host PID ${hostPid}: ${kill.stderr}`);
    const terminalDeadline = Date.now() + 20_000;
    while (observed.terminal === null) {
      assert(Date.now() < terminalDeadline, "timed out waiting for killed translate terminal");
      await delay(25);
      observed = await readObserved();
    }
    assertEqual(observed.terminal.event, "error", "killed translate is an error");
    assertEqual(observed.terminal.terminal, "outcome_unknown", "killed translate outcome unknown");
    assertEqual(observed.terminal.code, "port_disconnected", "killed translate disconnect code");
    assert(
      observed.chunkCount < many.length,
      `kill landed during request: ${observed.chunkCount} of ${many.length} chunks delivered`,
    );
    evidence("host-killed", {
      killedPid: hostPid,
      chunksBeforeKill,
      chunksDelivered: observed.chunkCount,
      segmentsRequested: many.length,
      terminal: observed.terminal,
    });

    await delay(1_500);
    assertEqual(hostProcesses(extensionId).length, 0, "no host respawn or auto-replay after kill");
    evidence("no-auto-replay", { hostProcessesAfterWait: 0, waitedMs: 1_500 });

    const statusAfter = await withTimeout(
      sendFixture(page, { kind: "status" }),
      20_000,
      "status after kill",
    );
    assertEqual(statusAfter.event, "result", "explicit reconnect status result");
    const relaunched = hostProcesses(extensionId);
    assertEqual(relaunched.length, 1, "explicit reconnect relaunched exactly one host");
    evidence("reconnect-status", { status: statusAfter, processes: relaunched });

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
      // Delete only the exact registration this run created: if the
      // key now holds anything else, refuse rather than remove a
      // registration that is not ours.
      const beforeRemove = registryState();
      assertEqual(beforeRemove.exists, true, "witness registration still present at cleanup");
      assertEqual(
        beforeRemove.defaultValue,
        manifestPath,
        "refusing to delete a registration that is not the witness manifest",
      );
      const remove = run("reg.exe", ["delete", REGISTRY_KEY, "/f", "/reg:64"]);
      assertEqual(remove.status, 0, `reg delete succeeds: ${remove.stderr}`);
      const after = registryState();
      assertEqual(after.exists, false, "registration truly absent after cleanup");
      evidence("registry-removed", { key: REGISTRY_KEY, view: "HKCU 64-bit", present: false });
    }
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
  evidence("witness-complete", { result: "pass" });
}

await main();
