import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FrameDecoder, encodeFrame } from "../../packages/native-host/src/framing";
import { NativeHostSession } from "../../packages/native-host/src/host";
import {
  SYNTHETIC_STORE_FILENAME,
  SyntheticAccountStore,
} from "../../packages/native-host/src/synthetic-account-store";

const CLIENT = "synthetic-client";
const SUBJECT = "synthetic-subject-a";
const EMAIL = "same-person@example.invalid";
let directory: string;
let path: string;
let counter: string;
const children: ChildProcessWithoutNullStreams[] = [];

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "glotterfly-synthetic-host-"));
  path = join(directory, SYNTHETIC_STORE_FILENAME);
  counter = join(directory, "refresh-counter.txt");
});

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
  }
  rmSync(directory, { recursive: true, force: true });
});

function file(): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

type Reply = Record<string, unknown>;

async function launch(overrides: Record<string, string> = {}, entry = "synthetic-main.ts") {
  const script = fileURLToPath(new URL(`../../packages/native-host/src/${entry}`, import.meta.url));
  const child = spawn(process.execPath, [script], {
    env: {
      GLOTTERFLY_SYNTHETIC_ACCOUNT_DIR: directory,
      GLOTTERFLY_SYNTHETIC_CLIENT_ID: CLIENT,
      GLOTTERFLY_SYNTHETIC_SUBJECT: SUBJECT,
      GLOTTERFLY_SYNTHETIC_EMAIL: EMAIL,
      GLOTTERFLY_SYNTHETIC_REFRESH_COUNTER_FILE: counter,
      ...overrides,
    },
    stdio: "pipe",
  });
  children.push(child);
  const decoder = new FrameDecoder();
  const replies: Reply[] = [];
  const waiters = new Map<string, (reply: Reply) => void>();
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  child.stdout.on("data", (chunk: Buffer) => {
    for (const value of decoder.push(chunk)) {
      const reply = value as Reply;
      replies.push(reply);
      const id = String(reply["id"]);
      waiters.get(id)?.(reply);
      waiters.delete(id);
    }
  });
  let sequence = 0;
  function request(op: string, fields: Reply = {}): Promise<Reply> {
    const id = `r${String(++sequence)}`;
    return new Promise((resolve) => {
      waiters.set(id, resolve);
      child.stdin.write(encodeFrame({ v: 1, id, op, ...fields }));
    });
  }
  async function close(kill = false): Promise<void> {
    const closed = once(child, "close");
    if (kill) child.kill("SIGKILL");
    else child.stdin.end();
    await closed;
    if (!kill) expect(child.exitCode).toBe(0);
    expect(stderr).toBe("");
  }
  const hello = await request("hello", { protocol: 1, client: "glotterfly-fixture" });
  return { request, close, hello, replies };
}

async function waitForRefresh(): Promise<void> {
  await vi.waitFor(() => {
    expect(existsSync(counter)).toBe(true);
  });
}

it.each([
  ["auth.cancel", "auth_cancelled"],
  ["logout", "auth_logout"],
  ["auth.start", "auth_replaced"],
])("reports the store sign-in interruption caused by %s", async (op, code) => {
  const replies: Reply[] = [];
  const host = new NativeHostSession((message) => replies.push(message), {
    syntheticAccount: {
      store: new SyntheticAccountStore({ directory, expectedClientId: CLIENT }),
      identity: { clientId: CLIENT, subject: SUBJECT },
      refreshSimulation: () => Promise.resolve("ok" as const),
    },
  });
  await host.handle({ v: 1, id: "h", op: "hello", protocol: 1, client: "glotterfly-fixture" });
  // Interrupt before the first store await resumes.
  const pending = host.handle({ v: 1, id: "first", op: "auth.start" });
  await Promise.all([pending, host.handle({ v: 1, id: "next", op })]);
  expect(replies.find((reply) => reply["id"] === "first")).toMatchObject({
    terminal: "cancelled",
    code,
  });
  expect(replies.find((reply) => reply["id"] === "next")).toMatchObject({ terminal: "completed" });
});

describe("synthetic account host processes", () => {
  it.each([
    { reason: "EOF", code: 0 },
    { reason: "fatal framing error", code: 2 },
  ])("exits on $reason even when stdout is blocked", async ({ code }) => {
    const script = fileURLToPath(
      new URL("../../packages/native-host/src/main.ts", import.meta.url),
    );
    // Fill the real pipe before startup and never consume it. Wait for exit, not stream close.
    const preload = "data:text/javascript,process.stdout.write(Buffer.alloc(8*1024*1024))";
    const child = spawn(process.execPath, ["--import", preload, script], {
      stdio: "pipe",
      timeout: 4_000,
      killSignal: "SIGKILL",
    });
    children.push(child);
    const exited = once(child, "exit");
    await once(child.stdout, "readable");
    if (code === 0) child.stdin.end();
    else child.stdin.write(Buffer.alloc(4));
    const result = await exited;
    child.stdout.destroy();
    expect(result).toEqual([code, null]);
  });

  it("flushes a final reply on ordinary EOF", async () => {
    const host = await launch();
    void host.request("status");
    await host.close();
    expect(host.replies.at(-1)).toMatchObject({ id: "r2", event: "result" });
  });

  it("keeps the registered entrypoint store-free even with fixture configuration", async () => {
    const host = await launch({}, "main.ts");
    expect(host.hello).toMatchObject({ capabilities: ["fake-translate"], signedIn: false });
    expect(host.hello).not.toHaveProperty("accountState");
    for (const op of ["auth.start", "auth.refresh", "auth.cancel"]) {
      expect(await host.request(op)).toMatchObject({ code: "auth_unavailable" });
    }
    expect(await host.request("logout")).toMatchObject({ signedIn: false });
    await host.close();
    expect(existsSync(path)).toBe(false);
  });

  it("recovers across restarts without accepting or returning identity over IPC", async () => {
    const first = await launch();
    expect(first.hello).toMatchObject({
      capabilities: ["synthetic-account-store"],
      accountState: "signed_out",
    });
    expect(await first.request("auth.start")).toMatchObject({ signedIn: true, generation: 1 });
    const hostId = file()["hostId"];
    await first.close();
    const second = await launch();
    expect(second.hello).toMatchObject({ signedIn: true, generation: 1 });
    for (const op of ["auth.start", "auth.refresh"]) {
      expect(await second.request(op, { subject: SUBJECT })).toMatchObject({
        terminal: "failed_before_start",
      });
    }
    expect(await second.request("auth.refresh")).toMatchObject({
      outcome: "refreshed",
      generation: 2,
    });
    expect(await second.request("logout")).toMatchObject({ outcome: "cleared", generation: 3 });
    await second.close();
    const third = await launch();
    expect(third.hello).toMatchObject({ signedIn: false, accountState: "signed_out" });
    expect(await third.request("auth.refresh")).toMatchObject({ code: "not_signed_in" });
    expect(await third.request("auth.start")).toMatchObject({ generation: 4 });
    expect(file()).toMatchObject({ hostId, clientBinding: CLIENT });
    const wire = JSON.stringify([...first.replies, ...second.replies, ...third.replies]);
    for (const value of [CLIENT, SUBJECT, EMAIL, String(hostId), "authority", "revision"]) {
      expect(wire).not.toContain(value);
    }
  });

  it("rejects fake translation after reconnect and after another port switches accounts", async () => {
    const first = await launch();
    await first.request("auth.start");
    await first.close();
    const host = await launch();
    expect(host.hello).toMatchObject({ capabilities: ["synthetic-account-store"], generation: 1 });
    const unavailable = { terminal: "failed_before_start", code: "translate_unavailable" };
    async function checkTranslation() {
      const result = await host.request("translate", {
        targetLanguage: "fi",
        segments: [{ id: "a", text: "Hello" }],
      });
      expect(result).toMatchObject(unavailable);
      expect(await host.request("translate.cancel", { targetId: result["id"] })).toMatchObject(
        unavailable,
      );
    }
    await checkTranslation();
    const other = await launch({ GLOTTERFLY_SYNTHETIC_SUBJECT: "synthetic-subject-b" });
    expect(await other.request("auth.start")).toMatchObject({ signedIn: true });
    await checkTranslation();
    expect(host.replies.some((reply) => reply["event"] === "chunk")).toBe(false);
  });

  it("isolates subjects sharing an email and refuses a different issued client", async () => {
    const a = await launch();
    await a.request("auth.start");
    await a.request("auth.refresh");
    await a.close();
    const b = await launch({ GLOTTERFLY_SYNTHETIC_SUBJECT: "synthetic-subject-b" });
    await b.request("auth.start");
    await b.request("auth.refresh");
    expect(file()["accounts"]).toEqual([
      { clientId: CLIENT, subject: SUBJECT, generation: 3, state: "signed_out", refreshCount: 1 },
      {
        clientId: CLIENT,
        subject: "synthetic-subject-b",
        generation: 2,
        state: "active",
        refreshCount: 1,
      },
    ]);
    const before = readFileSync(path, "utf8");
    expect(before).not.toContain(EMAIL);
    const other = await launch({ GLOTTERFLY_SYNTHETIC_CLIENT_ID: "other-client" });
    expect(other.hello).toMatchObject({ accountState: "unavailable" });
    expect(await other.request("auth.start")).toMatchObject({ code: "store_unavailable" });
    expect(await other.request("logout")).toMatchObject({ code: "logout_outcome_unknown" });
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("reports directory creation failure before sign-in starts", async () => {
    writeFileSync(path, "");
    const host = await launch({ GLOTTERFLY_SYNTHETIC_ACCOUNT_DIR: join(path, "child") });
    expect(await host.request("auth.start")).toMatchObject({
      terminal: "failed_before_start",
      code: "store_unavailable",
    });
  });

  it("does not prescribe logout while a writer holds the fence", async () => {
    const host = await launch({ GLOTTERFLY_SYNTHETIC_LOCK_TIMEOUT_MS: "0" });
    await host.request("auth.start");
    const lock = join(directory, "synthetic-account-store.lock");
    const fence = join(directory, "synthetic-account-store.uncertain");
    writeFileSync(lock, "");
    writeFileSync(fence, "");
    expect(await host.request("auth.refresh")).toMatchObject({
      terminal: "failed_before_start",
      code: "store_lock_contended",
    });
    rmSync(fence);
    rmSync(lock);
    expect(await host.request("auth.refresh")).toMatchObject({ outcome: "refreshed" });
  });

  it("bounds contention, allows cancellation and never duplicates a refresh", async () => {
    const owner = await launch({ GLOTTERFLY_SYNTHETIC_REFRESH_DELAY_MS: "1500" });
    await owner.request("auth.start");
    const other = await launch({ GLOTTERFLY_SYNTHETIC_LOCK_TIMEOUT_MS: "100" });
    const waiter = await launch();
    const refresh = owner.request("auth.refresh");
    await waitForRefresh();
    const waiting = waiter.request("auth.refresh");
    expect(await waiter.request("auth.cancel")).toMatchObject({ outcome: "cancelled" });
    expect(await waiting).toMatchObject({ terminal: "cancelled", code: "auth_cancelled" });
    for (const op of ["auth.refresh", "auth.start"]) {
      expect(await other.request(op)).toMatchObject({ code: "store_lock_contended" });
    }
    expect(await other.request("logout")).toMatchObject({ terminal: "outcome_unknown" });
    const stale = waiter.request("auth.refresh");
    expect(await refresh).toMatchObject({ outcome: "refreshed", generation: 2 });
    expect(await stale).toMatchObject({
      terminal: "failed_before_start",
      code: "auth_commit_stale",
    });
    expect(readFileSync(counter, "utf8")).toBe("refresh\n");
    expect(await other.request("auth.refresh")).toMatchObject({ generation: 3 });
    expect(await other.request("logout")).toMatchObject({ outcome: "cleared", generation: 4 });
    expect(await owner.request("auth.refresh")).toMatchObject({ code: "not_signed_in" });
    expect(readFileSync(counter, "utf8")).toBe("refresh\nrefresh\n");
  }, 10_000);

  it("drains a refresh on EOF without replying or stranding the lock", async () => {
    const owner = await launch({ GLOTTERFLY_SYNTHETIC_REFRESH_MODE: "hang" });
    await owner.request("auth.start");
    void owner.request("auth.refresh");
    await waitForRefresh();
    await owner.close();
    expect(owner.replies).toHaveLength(2);
    expect(file()["pendingOperation"]).toBeNull();
    const next = await launch({ GLOTTERFLY_SYNTHETIC_LOCK_TIMEOUT_MS: "0" });
    expect(next.hello).toMatchObject({ signedIn: false, requiresRelogin: true });
    expect(await next.request("logout")).toMatchObject({ outcome: "cleared_uncertain" });
  });

  it("suppresses a contended logout reply after EOF without claiming clearance", async () => {
    const host = await launch({ GLOTTERFLY_SYNTHETIC_LOCK_TIMEOUT_MS: "250" });
    await host.request("auth.start");
    const lock = join(directory, "synthetic-account-store.lock");
    writeFileSync(lock, "");
    void host.request("logout");
    await host.close();
    expect(host.replies).toHaveLength(2);
    rmSync(lock);
    expect((await launch({})).hello).toMatchObject({ signedIn: true });
  });

  it("clears the account when EOF races refresh cancellation and logout", async () => {
    const host = await launch({ GLOTTERFLY_SYNTHETIC_REFRESH_MODE: "hang" });
    await host.request("auth.start");
    void host.request("auth.refresh");
    await waitForRefresh();
    void host.request("logout");
    await host.close();
    // The lock may be released and logout acknowledged before stdin EOF arrives.
    const replies = host.replies.filter((reply) => reply["id"] === "r4");
    if (replies.length) expect(replies).toMatchObject([{ outcome: "cleared_uncertain" }]);
    const next = await launch({ GLOTTERFLY_SYNTHETIC_LOCK_TIMEOUT_MS: "0" });
    expect(await next.request("status")).toMatchObject({ accountState: "signed_out" });
    expect(await next.request("auth.start")).toMatchObject({ signedIn: true });
  });

  it("reports uncertain rotation when cancelled after the provider starts", async () => {
    const host = await launch({ GLOTTERFLY_SYNTHETIC_REFRESH_MODE: "hang" });
    await host.request("auth.start");
    const refresh = host.request("auth.refresh");
    await waitForRefresh();
    await host.request("auth.cancel");
    expect(await refresh).toMatchObject({ terminal: "outcome_unknown", code: "auth_cancelled" });
    expect(await host.request("status")).toMatchObject({
      accountState: "uncertain_requires_relogin",
      requiresRelogin: true,
    });
  });

  it("cancels an active refresh before confirming IPC logout", async () => {
    const host = await launch({
      GLOTTERFLY_SYNTHETIC_REFRESH_MODE: "hang",
      GLOTTERFLY_SYNTHETIC_LOCK_TIMEOUT_MS: "0",
    });
    await host.request("auth.start");
    const refresh = host.request("auth.refresh");
    await waitForRefresh();
    expect(await host.request("logout")).toMatchObject({ outcome: "cleared_uncertain" });
    expect(await refresh).toMatchObject({ terminal: "outcome_unknown", code: "auth_logout" });
    expect(await host.request("status")).toMatchObject({ accountState: "signed_out" });
    expect(await host.request("auth.refresh")).toMatchObject({ code: "not_signed_in" });
    expect(readFileSync(counter, "utf8")).toBe("refresh\n");
  });

  it("requires explicit logout before reauthentication across a durability fence", async () => {
    const host = await launch();
    await host.request("auth.start");
    writeFileSync(join(directory, "synthetic-account-store.uncertain"), "");
    for (const op of ["auth.refresh", "auth.start"]) {
      expect(await host.request(op)).toMatchObject({
        code: "requires_relogin",
        message: "Sign out before signing in again.",
      });
    }
    expect(await host.request("logout")).toMatchObject({ outcome: "cleared" });
    expect(await host.request("auth.start")).toMatchObject({ signedIn: true });
  });

  it("never steals a killed refresh owner's lock", async () => {
    const owner = await launch({ GLOTTERFLY_SYNTHETIC_REFRESH_MODE: "hang" });
    await owner.request("auth.start");
    const hostId = file()["hostId"];
    void owner.request("auth.refresh");
    await waitForRefresh();
    await owner.close(true);
    const next = await launch({ GLOTTERFLY_SYNTHETIC_LOCK_TIMEOUT_MS: "100" });
    expect(next.hello).toMatchObject({ signedIn: false, requiresRelogin: true, generation: 1 });
    for (const op of ["auth.refresh", "auth.start"]) {
      expect(await next.request(op)).toMatchObject({ code: "store_lock_contended" });
    }
    expect(await next.request("logout")).toMatchObject({ code: "logout_outcome_unknown" });
    expect(readFileSync(counter, "utf8")).toBe("refresh\n");
    await next.close();
    rmSync(directory, { recursive: true });
    const reset = await launch();
    expect(await reset.request("auth.start")).toMatchObject({ generation: 1 });
    expect(file()["hostId"]).not.toBe(hostId);
  });

  it.each(["hang", "unknown", "revoked"])("reports %s and requires fresh sign-in", async (mode) => {
    const host = await launch({
      GLOTTERFLY_SYNTHETIC_REFRESH_MODE: mode,
      GLOTTERFLY_SYNTHETIC_OPERATION_TIMEOUT_MS: "200",
    });
    await host.request("auth.start");
    const revoked = mode === "revoked";
    expect(await host.request("auth.refresh")).toMatchObject(
      revoked
        ? { outcome: "revoked", signedIn: false, generation: 2 }
        : { terminal: "outcome_unknown", code: "refresh_outcome_unknown" },
    );
    expect(await host.request("status")).toMatchObject({
      signedIn: false,
      accountState: revoked ? "signed_out" : "uncertain_requires_relogin",
      requiresRelogin: !revoked,
    });
    expect(await host.request("auth.refresh")).toMatchObject({
      code: revoked ? "not_signed_in" : "requires_relogin",
    });
    expect(readFileSync(counter, "utf8")).toBe("refresh\n");
    expect(await host.request("auth.start")).toMatchObject({ signedIn: true });
  });

  it("does not overwrite malformed state or claim local clearance", async () => {
    writeFileSync(path, '{"version":1,"kind":');
    const host = await launch();
    expect(host.hello).toMatchObject({ signedIn: false, accountState: "unavailable" });
    for (const op of ["auth.start", "auth.refresh"]) {
      expect(await host.request(op)).toMatchObject({ code: "store_unavailable" });
    }
    expect(await host.request("logout")).toMatchObject({ terminal: "outcome_unknown" });
    expect(readFileSync(path, "utf8")).toBe('{"version":1,"kind":');
  });
});
