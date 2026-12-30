import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { FrameDecoder, encodeFrame } from "../../packages/native-host/src/framing";
import { NativeHostSession } from "../../packages/native-host/src/host";
import type { HostMessage } from "../../packages/native-host/src/protocol";
import {
  SYNTHETIC_STORE_FILENAME,
  SyntheticAccountStore,
  SyntheticAccountStoreError,
  type SyntheticRefreshSimulation,
} from "../../packages/native-host/src/synthetic-account-store";

// Slice 4 witness suite. Everything here is synthetic and disposable:
// fixture identities, a temporary directory per test, simulated
// refresh steps and no provider, credential, token or real account.
// Process tests spawn the actual host entrypoints (main.ts for the
// unchanged default, synthetic-main.ts for the opt-in store) and
// speak the real framed protocol, including two independent host
// processes sharing one disposable store.

const CLIENT = "synthetic-client";
const SUBJECT_A = "synthetic-subject-a";
const SUBJECT_B = "synthetic-subject-b";
const EMAIL = "same-person@example.invalid";
const SYNTHETIC_MAIN = fileURLToPath(
  new URL("../../packages/native-host/src/synthetic-main.ts", import.meta.url),
);
const DEFAULT_MAIN = fileURLToPath(
  new URL("../../packages/native-host/src/main.ts", import.meta.url),
);

const tempDirs: string[] = [];
const processes: HostProcess[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "glotterfly-synthetic-account-"));
  tempDirs.push(dir);
  return dir;
}

function makeStore(
  directory: string,
  options: {
    expectedClientId?: string;
    lockTimeoutMs?: number;
    operationTimeoutMs?: number;
    faultInjection?: { afterTempFsync?: () => void };
  } = {},
): SyntheticAccountStore {
  return new SyntheticAccountStore({
    directory,
    expectedClientId: options.expectedClientId ?? CLIENT,
    ...(options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs }),
    ...(options.operationTimeoutMs === undefined
      ? {}
      : { operationTimeoutMs: options.operationTimeoutMs }),
    ...(options.faultInjection === undefined ? {} : { faultInjection: options.faultInjection }),
  });
}

function storeFile(directory: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(directory, SYNTHETIC_STORE_FILENAME), "utf8")) as Record<
    string,
    unknown
  >;
}

function counterLines(path: string): number {
  if (!existsSync(path)) return 0;
  return readFileSync(path, "utf8").split("\n").filter(Boolean).length;
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition.");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

type Terminal = Record<string, unknown>;

class HostProcess {
  readonly messages: Terminal[] = [];
  private readonly child: ChildProcess;
  private readonly decoder = new FrameDecoder();
  private readonly waiters = new Map<
    string,
    { resolve: (message: Terminal) => void; reject: (error: Error) => void }
  >();
  private counter = 0;
  private stderr = "";
  readonly exited: Promise<number | null>;

  constructor(entry: string, env: Record<string, string>) {
    this.child = spawn(process.execPath, [entry], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    processes.push(this);
    const stdout = this.child.stdout;
    const stderr = this.child.stderr;
    if (stdout === null || stderr === null || this.child.stdin === null) {
      throw new Error("Host process pipes unavailable.");
    }
    stdout.on("data", (chunk: Buffer) => {
      for (const value of this.decoder.push(chunk)) {
        const message = value as Terminal;
        this.messages.push(message);
        const waiter = this.waiters.get(String(message["id"]));
        if (
          waiter !== undefined &&
          (message["event"] === "result" || message["event"] === "error")
        ) {
          this.waiters.delete(String(message["id"]));
          waiter.resolve(message);
        }
      }
    });
    stderr.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString("utf8");
    });
    this.exited = new Promise((resolve) => {
      this.child.on("exit", (code) => {
        resolve(code);
      });
    });
  }

  get stderrText(): string {
    return this.stderr;
  }

  async request(op: string, fields: Record<string, unknown> = {}): Promise<Terminal> {
    this.counter += 1;
    const id = `r${String(this.counter)}`;
    const stdin = this.child.stdin;
    if (stdin === null) throw new Error("Host stdin unavailable.");
    const terminal = new Promise<Terminal>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        reject(new Error(`Timed out waiting for ${op} terminal.`));
      }, 10_000);
      this.waiters.set(id, {
        resolve: (message) => {
          clearTimeout(timer);
          resolve(message);
        },
        reject,
      });
    });
    stdin.write(encodeFrame({ v: 1, id, op, ...fields }));
    return terminal;
  }

  async hello(): Promise<Terminal> {
    return this.request("hello", { client: "glotterfly-fixture", protocol: 1 });
  }

  kill(signal: NodeJS.Signals = "SIGKILL"): void {
    this.child.kill(signal);
  }

  async close(): Promise<void> {
    if (this.child.exitCode !== null) return;
    this.child.stdin?.end();
    const timedOut = await Promise.race([
      this.exited.then(() => false),
      new Promise<boolean>((resolve) => {
        setTimeout(() => {
          resolve(true);
        }, 3_000);
      }),
    ]);
    if (timedOut) {
      this.child.kill("SIGKILL");
      await this.exited;
    }
  }
}

function syntheticEnv(
  directory: string,
  overrides: Record<string, string> = {},
): Record<string, string> {
  return {
    GLOTTERFLY_SYNTHETIC_ACCOUNT_DIR: directory,
    GLOTTERFLY_SYNTHETIC_CLIENT_ID: CLIENT,
    GLOTTERFLY_SYNTHETIC_SUBJECT: SUBJECT_A,
    GLOTTERFLY_SYNTHETIC_EMAIL: EMAIL,
    ...overrides,
  };
}

afterEach(async () => {
  for (const host of processes.splice(0)) {
    host.kill();
    await host.exited.catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("synthetic account store", () => {
  it("keeps separate account records, stable host identity and client binding across sign-out", async () => {
    const dir = tempDir();
    const store = makeStore(dir);
    expect(store.status()).toMatchObject({ state: "signed_out", hostBound: false, revision: 0 });

    const first = await store.signIn({ clientId: CLIENT, subject: SUBJECT_A });
    const hostId = storeFile(dir)["hostId"];
    expect(hostId).toMatch(/^synthetic-host-/);
    expect(first.generation).toBe(1);

    // Switching accounts signs the previous one out locally with a
    // generation bump; records stay separate and unmixed.
    const second = await store.signIn({ clientId: CLIENT, subject: SUBJECT_B });
    expect(second.generation).toBe(1);
    let file = storeFile(dir);
    expect(file["accounts"]).toEqual([
      {
        clientId: CLIENT,
        subject: SUBJECT_A,
        generation: 2,
        state: "signed_out",
        refreshCount: 0,
      },
      { clientId: CLIENT, subject: SUBJECT_B, generation: 1, state: "active", refreshCount: 0 },
    ]);
    expect(file["clientBinding"]).toBe(CLIENT);
    expect(JSON.stringify(file)).not.toContain(EMAIL);
    expect(JSON.stringify(file)).not.toMatch(/token|secret|session-/i);

    // A restarted store instance recovers the same session, host
    // identity and binding.
    const restarted = makeStore(dir);
    expect(restarted.status()).toMatchObject({
      state: "signed_in",
      signedIn: true,
      generation: 1,
      hostBound: true,
    });
    expect(restarted.status().authority).toEqual(second.authority);

    const out = await restarted.signOut();
    expect(out).toEqual({ outcome: "cleared", generation: 2 });
    file = storeFile(dir);
    expect(file["hostId"]).toBe(hostId);
    expect(file["clientBinding"]).toBe(CLIENT);
    expect(file["activeAccount"]).toBeNull();
    expect(await restarted.signOut()).toEqual({ outcome: "already_signed_out", generation: 0 });

    // Fresh sign-in reuses the same record with a new generation;
    // the signed-out generation is never reopened.
    const again = await restarted.signIn({ clientId: CLIENT, subject: SUBJECT_B });
    expect(again.generation).toBe(3);
    expect(storeFile(dir)["accounts"]).toHaveLength(2);
    expect(storeFile(dir)["hostId"]).toBe(hostId);
  });

  it("does not create the disposable directory on a status read", async () => {
    const nested = join(tempDir(), "nested-store");
    const store = makeStore(nested);
    expect(store.status()).toMatchObject({ state: "signed_out", hostBound: false });
    expect(existsSync(nested)).toBe(false);
    await store.signIn({ clientId: CLIENT, subject: SUBJECT_A });
    expect(existsSync(join(nested, SYNTHETIC_STORE_FILENAME))).toBe(true);
  });

  it("refuses a different client even with the same subject, leaving records untouched", async () => {
    const dir = tempDir();
    const store = makeStore(dir);
    await store.signIn({ clientId: CLIENT, subject: SUBJECT_A });
    const before = readFileSync(join(dir, SYNTHETIC_STORE_FILENAME), "utf8");

    await expect(
      store.signIn({ clientId: "other-client", subject: SUBJECT_A }),
    ).rejects.toMatchObject({ code: "client_binding_mismatch" });
    const otherClientStore = makeStore(dir, { expectedClientId: "other-client" });
    expect(otherClientStore.status().state).toBe("unavailable");
    await expect(
      otherClientStore.signIn({ clientId: "other-client", subject: SUBJECT_B }),
    ).rejects.toMatchObject({ code: "client_binding_mismatch" });
    await expect(otherClientStore.signOut()).rejects.toMatchObject({
      code: "client_binding_mismatch",
    });
    expect(readFileSync(join(dir, SYNTHETIC_STORE_FILENAME), "utf8")).toBe(before);
    expect(store.status()).toMatchObject({ state: "signed_in", generation: 1 });
  });

  it("rejects stale authority and stale sign-in commits after logout and account switch", async () => {
    const dir = tempDir();
    const store = makeStore(dir);
    const first = await store.signIn({ clientId: CLIENT, subject: SUBJECT_A });
    const revisionAtAttemptStart = store.status().revision;
    await store.signOut();

    let simulations = 0;
    const simulate: SyntheticRefreshSimulation = () => {
      simulations += 1;
      return Promise.resolve("ok");
    };
    await expect(store.refresh(first.authority, simulate)).rejects.toMatchObject({
      code: "not_signed_in",
    });
    await expect(
      store.signIn(
        { clientId: CLIENT, subject: SUBJECT_A },
        { expectedRevision: revisionAtAttemptStart },
      ),
    ).rejects.toMatchObject({ code: "stale_revision" });
    expect(simulations).toBe(0);
    expect(store.status().state).toBe("signed_out");

    // Account switch also kills the previous authority.
    const a = await store.signIn({ clientId: CLIENT, subject: SUBJECT_A });
    await store.signIn({ clientId: CLIENT, subject: SUBJECT_B });
    await expect(store.refresh(a.authority, simulate)).rejects.toMatchObject({
      code: "not_signed_in",
    });
    expect(simulations).toBe(0);
  });

  it("refreshes once per generation and settles revoked, unknown and cancelled truthfully", async () => {
    const dir = tempDir();
    const store = makeStore(dir, { operationTimeoutMs: 200 });
    const signedIn = await store.signIn({ clientId: CLIENT, subject: SUBJECT_A });

    const refreshed = await store.refresh(signedIn.authority, () => Promise.resolve("ok"));
    expect(refreshed).toMatchObject({ outcome: "refreshed", generation: 2 });
    if (refreshed.outcome !== "refreshed") throw new Error("expected refreshed");
    // The old generation cannot refresh again.
    let simulations = 0;
    await expect(
      store.refresh(signedIn.authority, () => {
        simulations += 1;
        return Promise.resolve("ok");
      }),
    ).rejects.toMatchObject({ code: "stale_generation" });
    expect(simulations).toBe(0);

    const revoked = await store.refresh(refreshed.authority, () => Promise.resolve("revoked"));
    expect(revoked).toEqual({ outcome: "revoked", generation: 3 });
    expect(store.status()).toMatchObject({ state: "signed_out", signedIn: false });
    await expect(
      store.refresh(refreshed.authority, () => Promise.resolve("ok")),
    ).rejects.toMatchObject({ code: "not_signed_in" });

    // Fresh sign-in after revocation creates a new generation.
    const again = await store.signIn({ clientId: CLIENT, subject: SUBJECT_A });
    expect(again.generation).toBe(4);
    const unknown = await store.refresh(again.authority, () => Promise.resolve("unknown"));
    expect(unknown).toEqual({ outcome: "outcome_unknown", generation: 4, requiresRelogin: true });
    expect(store.status()).toMatchObject({
      state: "uncertain_requires_relogin",
      signedIn: false,
      requiresRelogin: true,
      authority: null,
    });
    // Logout clears uncertain state truthfully, then sign-in works.
    expect(await store.signOut()).toMatchObject({ outcome: "cleared_uncertain" });
    const recovered = await store.signIn({ clientId: CLIENT, subject: SUBJECT_A });

    // Cancel during the simulated step settles uncertain, and a
    // hung simulation is bounded by the operation deadline.
    const controller = new AbortController();
    const pending = store.refresh(
      recovered.authority,
      (signal) =>
        new Promise<"ok">((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              reject(new Error("aborted"));
            },
            { once: true },
          );
        }),
      { signal: controller.signal },
    );
    await waitFor(() => storeFile(dir)["pendingOperation"] !== null);
    controller.abort();
    await expect(pending).resolves.toMatchObject({ outcome: "cancelled", requiresRelogin: true });
    expect(store.status().state).toBe("uncertain_requires_relogin");

    const relogin = await store.signIn({ clientId: CLIENT, subject: SUBJECT_A });
    const started = Date.now();
    const hung = await store.refresh(relogin.authority, () => new Promise<"ok">(() => undefined));
    expect(hung).toMatchObject({ outcome: "outcome_unknown", requiresRelogin: true });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(store.status().state).toBe("uncertain_requires_relogin");
  });

  it("fails closed on malformed, partial and symlinked state without overwriting it", async () => {
    const variants: { name: string; mutate: (file: Record<string, unknown>) => string }[] = [
      { name: "truncated", mutate: () => '{"version":1,"kind":' },
      { name: "unknown field", mutate: (file) => JSON.stringify({ ...file, extra: true }) },
      {
        name: "duplicate account",
        mutate: (file) =>
          JSON.stringify({
            ...file,
            accounts: [...(file["accounts"] as unknown[]), ...(file["accounts"] as unknown[])],
          }),
      },
      {
        name: "active account missing",
        mutate: (file) =>
          JSON.stringify({ ...file, activeAccount: { clientId: CLIENT, subject: "ghost" } }),
      },
      {
        name: "pending without active",
        mutate: (file) =>
          JSON.stringify({
            ...file,
            activeAccount: null,
            accounts: (file["accounts"] as Record<string, unknown>[]).map((account) => ({
              ...account,
              state: "signed_out",
            })),
            pendingOperation: {
              kind: "refresh",
              clientId: CLIENT,
              subject: SUBJECT_A,
              baseGeneration: 1,
              operationId: "abcdefghijklmnop",
            },
          }),
      },
      { name: "oversize", mutate: (file) => `${JSON.stringify(file)}${" ".repeat(70_000)}` },
    ];
    for (const variant of variants) {
      const dir = tempDir();
      const store = makeStore(dir);
      await store.signIn({ clientId: CLIENT, subject: SUBJECT_A });
      const path = join(dir, SYNTHETIC_STORE_FILENAME);
      writeFileSync(path, variant.mutate(storeFile(dir)), "utf8");
      const corrupted = readFileSync(path, "utf8");
      const reopened = makeStore(dir);
      expect(reopened.status(), variant.name).toMatchObject({
        state: "unavailable",
        signedIn: false,
        authority: null,
      });
      await expect(
        reopened.signIn({ clientId: CLIENT, subject: SUBJECT_B }),
        variant.name,
      ).rejects.toBeInstanceOf(SyntheticAccountStoreError);
      await expect(reopened.signOut(), variant.name).rejects.toBeInstanceOf(
        SyntheticAccountStoreError,
      );
      expect(readFileSync(path, "utf8"), variant.name).toBe(corrupted);
    }

    if (process.platform !== "win32") {
      const dir = tempDir();
      const store = makeStore(dir);
      await store.signIn({ clientId: CLIENT, subject: SUBJECT_A });
      const path = join(dir, SYNTHETIC_STORE_FILENAME);
      const target = join(dir, "target.json");
      writeFileSync(target, readFileSync(path, "utf8"), "utf8");
      rmSync(path);
      symlinkSync(target, path);
      const reopened = makeStore(dir);
      expect(reopened.status().state).toBe("unavailable");
      await expect(reopened.signIn({ clientId: CLIENT, subject: SUBJECT_B })).rejects.toMatchObject(
        { code: "store_malformed" },
      );
    }
  });

  it("ignores partial temporary files and survives a crash before the atomic rename", async () => {
    const dir = tempDir();
    let failNextWrite = false;
    let writesUntilFailure = -1;
    const store = makeStore(dir, {
      faultInjection: {
        afterTempFsync: () => {
          if (failNextWrite) {
            failNextWrite = false;
            throw new Error("simulated crash before rename");
          }
          if (writesUntilFailure > 0) {
            writesUntilFailure -= 1;
            if (writesUntilFailure === 0) throw new Error("simulated crash before rename");
          }
        },
      },
    });
    const signedIn = await store.signIn({ clientId: CLIENT, subject: SUBJECT_A });
    const before = readFileSync(join(dir, SYNTHETIC_STORE_FILENAME), "utf8");

    // A partial temporary file from a crashed writer is ignored by
    // readers and cleaned by the next writer under the lock.
    writeFileSync(join(dir, ".synthetic-account-store.json.tmp-partial"), "{", "utf8");
    expect(store.status()).toMatchObject({ state: "signed_in", generation: 1 });

    // Crash after temp fsync, before rename, during sign-out intent:
    // the previous file stays intact and readable.
    failNextWrite = true;
    await expect(store.signOut()).rejects.toMatchObject({ code: "store_write_failed" });
    expect(readFileSync(join(dir, SYNTHETIC_STORE_FILENAME), "utf8")).toBe(before);
    expect(store.status()).toMatchObject({ state: "signed_in", generation: 1 });

    // Crash before the refresh commit rename: intent is durable,
    // so the outcome is unknown and the generation requires a fresh
    // sign-in instead of a second refresh.
    writesUntilFailure = 2;
    const result = await store.refresh(signedIn.authority, () => Promise.resolve("ok"));
    expect(result).toMatchObject({ outcome: "outcome_unknown", requiresRelogin: true });
    expect(storeFile(dir)["pendingOperation"]).toMatchObject({ kind: "refresh" });
    expect(store.status()).toMatchObject({
      state: "uncertain_requires_relogin",
      signedIn: false,
      generation: 1,
    });
    const recovered = await store.signIn({ clientId: CLIENT, subject: SUBJECT_A });
    expect(recovered.generation).toBeGreaterThan(1);
    expect(store.status().state).toBe("signed_in");
  });

  it("serialises writers with a bounded lock and bounded cancellation while waiting", async () => {
    const dir = tempDir();
    const owner = makeStore(dir);
    const waiter = makeStore(dir, { lockTimeoutMs: 150 });
    const signedIn = await owner.signIn({ clientId: CLIENT, subject: SUBJECT_A });

    const gate = deferred<"ok">();
    const refresh = owner.refresh(signedIn.authority, () => gate.promise);
    await waitFor(() => storeFile(dir)["pendingOperation"] !== null);

    // Contention fails closed inside the bound; nothing is stolen.
    const started = Date.now();
    await expect(waiter.signOut()).rejects.toMatchObject({ code: "store_lock_contended" });
    expect(Date.now() - started).toBeLessThan(2_000);
    await expect(waiter.signIn({ clientId: CLIENT, subject: SUBJECT_B })).rejects.toMatchObject({
      code: "store_lock_contended",
    });

    // Cancellation while waiting for the lock is bounded too and
    // changes nothing.
    const controller = new AbortController();
    const waiting = makeStore(dir, { lockTimeoutMs: 5_000 }).signOut({
      signal: controller.signal,
    });
    setTimeout(() => {
      controller.abort();
    }, 50);
    await expect(waiting).rejects.toMatchObject({ code: "cancelled" });
    expect(storeFile(dir)["pendingOperation"]).toMatchObject({ kind: "refresh" });

    gate.resolve("ok");
    await expect(refresh).resolves.toMatchObject({ outcome: "refreshed", generation: 2 });
    expect(await waiter.signOut()).toEqual({ outcome: "cleared", generation: 3 });
  });

  it("bounds the number of account records", async () => {
    const dir = tempDir();
    const store = makeStore(dir);
    for (let index = 0; index < 8; index += 1) {
      await store.signIn({ clientId: CLIENT, subject: `synthetic-subject-${String(index)}` });
    }
    await expect(
      store.signIn({ clientId: CLIENT, subject: "synthetic-subject-overflow" }),
    ).rejects.toMatchObject({ code: "account_limit" });
    expect(storeFile(dir)["accounts"]).toHaveLength(8);
  });

  it("binds the subject validated by the synthetic OAuth flow, never over IPC", async () => {
    const dir = tempDir();
    const store = makeStore(dir);
    const messages: HostMessage[] = [];
    const session = new NativeHostSession(
      (message) => {
        messages.push(message);
      },
      {
        syntheticAuth: {
          provider: {
            clientId: CLIENT,
            authorizationEndpoint: "http://127.0.0.1:9/authorize",
            exchange: () =>
              Promise.resolve({
                accessToken: "synthetic-access-value",
                idToken: "synthetic-id-value",
                tokenType: "Bearer",
                expiresInSeconds: 600,
                scope: "openid chatgpt.tokens.use.direct",
              }),
          },
          validateIdentity: () => Promise.resolve({ subject: "oauth-validated-subject" }),
          openBrowser: async (url: string) => {
            const authorize = new URL(url);
            const redirect = new URL(authorize.searchParams.get("redirect_uri") ?? "");
            redirect.searchParams.set("code", "synthetic-code");
            redirect.searchParams.set("state", authorize.searchParams.get("state") ?? "");
            redirect.searchParams.set("client_id", CLIENT);
            await fetch(redirect);
          },
        },
        syntheticAccount: {
          store,
          refreshSimulation: () => Promise.resolve("ok"),
        },
      },
    );
    await session.handle({
      v: 1,
      id: "h1",
      op: "hello",
      client: "glotterfly-fixture",
      protocol: 1,
    });
    await session.handle({ v: 1, id: "a1", op: "auth.start" });
    expect(messages.at(-1)).toMatchObject({
      id: "a1",
      event: "result",
      signedIn: true,
      generation: 1,
      accountState: "signed_in",
    });
    expect(storeFile(dir)["accounts"]).toEqual([
      {
        clientId: CLIENT,
        subject: "oauth-validated-subject",
        generation: 1,
        state: "active",
        refreshCount: 0,
      },
    ]);
    const wire = JSON.stringify(messages);
    expect(wire).not.toContain("oauth-validated-subject");
    expect(wire).not.toContain("synthetic-access-value");
    expect(readFileSync(join(dir, SYNTHETIC_STORE_FILENAME), "utf8")).not.toContain(
      "synthetic-access-value",
    );
    session.dispose();
  });
});

describe("synthetic account store host processes", () => {
  it("leaves the default entrypoint unchanged and ignores synthetic configuration", async () => {
    const dir = join(tempDir(), "must-not-be-created");
    const host = new HostProcess(DEFAULT_MAIN, syntheticEnv(dir));
    const hello = await host.hello();
    expect(hello).toMatchObject({
      event: "result",
      capabilities: ["fake-translate"],
      signedIn: false,
      generation: 0,
    });
    expect(hello["accountState"]).toBeUndefined();
    expect(await host.request("auth.start")).toMatchObject({
      event: "error",
      terminal: "failed_before_start",
      code: "auth_unavailable",
    });
    expect(await host.request("auth.refresh")).toMatchObject({
      event: "error",
      terminal: "failed_before_start",
      code: "auth_unavailable",
    });
    expect(await host.request("auth.cancel")).toMatchObject({
      event: "error",
      terminal: "failed_before_start",
      code: "auth_unavailable",
    });
    expect(await host.request("logout")).toMatchObject({
      event: "result",
      signedIn: false,
    });
    expect(existsSync(dir)).toBe(false);
    await host.close();
    expect(host.stderrText).toBe("");
  }, 20_000);

  it("recovers the session across host restarts and preserves binding across sign-out", async () => {
    const dir = tempDir();
    const first = new HostProcess(SYNTHETIC_MAIN, syntheticEnv(dir));
    expect(await first.hello()).toMatchObject({
      capabilities: ["fake-translate", "synthetic-account-store"],
      signedIn: false,
      accountState: "signed_out",
    });
    expect(await first.request("auth.start")).toMatchObject({
      event: "result",
      signedIn: true,
      generation: 1,
      accountState: "signed_in",
    });
    const hostId = storeFile(dir)["hostId"];
    await first.close();

    const second = new HostProcess(SYNTHETIC_MAIN, syntheticEnv(dir));
    await second.hello();
    expect(await second.request("status")).toMatchObject({
      signedIn: true,
      generation: 1,
      accountState: "signed_in",
      requiresRelogin: false,
    });
    expect(await second.request("auth.refresh")).toMatchObject({
      event: "result",
      outcome: "refreshed",
      generation: 2,
    });
    expect(await second.request("logout")).toMatchObject({
      event: "result",
      signedIn: false,
      outcome: "cleared",
      generation: 3,
    });
    await second.close();

    const third = new HostProcess(SYNTHETIC_MAIN, syntheticEnv(dir));
    await third.hello();
    expect(await third.request("status")).toMatchObject({
      signedIn: false,
      accountState: "signed_out",
    });
    expect(await third.request("auth.refresh")).toMatchObject({
      event: "error",
      terminal: "failed_before_start",
      code: "not_signed_in",
    });
    expect(await third.request("auth.start")).toMatchObject({
      event: "result",
      signedIn: true,
      generation: 4,
    });
    expect(storeFile(dir)["hostId"]).toBe(hostId);
    expect(storeFile(dir)["clientBinding"]).toBe(CLIENT);
    expect(storeFile(dir)["accounts"]).toHaveLength(1);
    const wire = JSON.stringify([...first.messages, ...second.messages, ...third.messages]);
    expect(wire).not.toContain(SUBJECT_A);
    expect(wire).not.toContain(EMAIL);
    expect(wire).not.toContain(String(hostId));
    await third.close();
  }, 20_000);

  it("allows one concurrent refresh writer and refuses the second inside its bound", async () => {
    const dir = tempDir();
    const counter = join(dir, "refresh-counter.txt");
    const setup = new HostProcess(SYNTHETIC_MAIN, syntheticEnv(dir));
    await setup.hello();
    await setup.request("auth.start");
    await setup.close();

    const owner = new HostProcess(
      SYNTHETIC_MAIN,
      syntheticEnv(dir, {
        GLOTTERFLY_SYNTHETIC_REFRESH_DELAY_MS: "900",
        GLOTTERFLY_SYNTHETIC_REFRESH_COUNTER_FILE: counter,
      }),
    );
    const contender = new HostProcess(
      SYNTHETIC_MAIN,
      syntheticEnv(dir, {
        GLOTTERFLY_SYNTHETIC_LOCK_TIMEOUT_MS: "250",
        GLOTTERFLY_SYNTHETIC_REFRESH_COUNTER_FILE: counter,
      }),
    );
    await owner.hello();
    await contender.hello();
    const ownerRefresh = owner.request("auth.refresh");
    await waitFor(() => counterLines(counter) === 1);
    const started = Date.now();
    expect(await contender.request("auth.refresh")).toMatchObject({
      event: "error",
      terminal: "failed_before_start",
      code: "store_lock_contended",
    });
    expect(Date.now() - started).toBeLessThan(850);
    expect(counterLines(counter)).toBe(1);
    expect(await ownerRefresh).toMatchObject({
      event: "result",
      outcome: "refreshed",
      generation: 2,
    });
    expect(counterLines(counter)).toBe(1);
    // A later sequential refresh adopts the new generation and is
    // a distinct, legitimate refresh.
    expect(await contender.request("auth.refresh")).toMatchObject({
      event: "result",
      outcome: "refreshed",
      generation: 3,
    });
    expect(counterLines(counter)).toBe(2);
    await owner.close();
    await contender.close();
  }, 20_000);

  it("reports uncertain after the owner is killed mid-refresh and never refreshes that generation again", async () => {
    const dir = tempDir();
    const counter = join(dir, "refresh-counter.txt");
    const owner = new HostProcess(
      SYNTHETIC_MAIN,
      syntheticEnv(dir, {
        GLOTTERFLY_SYNTHETIC_REFRESH_DELAY_MS: "5000",
        GLOTTERFLY_SYNTHETIC_REFRESH_COUNTER_FILE: counter,
      }),
    );
    await owner.hello();
    await owner.request("auth.start");
    const hostId = storeFile(dir)["hostId"];
    const refresh = owner.request("auth.refresh");
    refresh.catch(() => undefined);
    await waitFor(() => counterLines(counter) === 1 && storeFile(dir)["pendingOperation"] !== null);
    owner.kill("SIGKILL");
    await owner.exited;

    const restarted = new HostProcess(
      SYNTHETIC_MAIN,
      syntheticEnv(dir, {
        GLOTTERFLY_SYNTHETIC_LOCK_TIMEOUT_MS: "300",
        GLOTTERFLY_SYNTHETIC_REFRESH_COUNTER_FILE: counter,
      }),
    );
    await restarted.hello();
    expect(await restarted.request("status")).toMatchObject({
      signedIn: false,
      accountState: "uncertain_requires_relogin",
      requiresRelogin: true,
      generation: 1,
    });
    // Refresh waits bounded on the dead owner's lock and fails
    // closed; it never becomes a second refresh of the uncertain
    // generation.
    expect(await restarted.request("auth.refresh")).toMatchObject({
      event: "error",
      terminal: "failed_before_start",
      code: "store_lock_contended",
    });
    // The dead owner's lock is never stolen, so even a fresh
    // sign-in fails closed inside its bound instead of becoming a
    // second writer. This is the documented platform limitation.
    const started = Date.now();
    expect(await restarted.request("auth.start")).toMatchObject({
      event: "error",
      terminal: "failed_before_start",
      code: "store_lock_contended",
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(await restarted.request("logout")).toMatchObject({
      event: "error",
      terminal: "outcome_unknown",
      code: "logout_outcome_unknown",
    });
    expect(counterLines(counter)).toBe(1);
    const file = storeFile(dir);
    expect(file["accounts"]).toEqual([
      {
        clientId: CLIENT,
        subject: SUBJECT_A,
        generation: 1,
        state: "active",
        refreshCount: 0,
      },
    ]);
    await restarted.close();

    // Recovery in this disposable prototype is deleting the store
    // directory, which creates a new host identity rather than
    // reopening the uncertain generation.
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir);
    const reset = new HostProcess(SYNTHETIC_MAIN, syntheticEnv(dir));
    await reset.hello();
    expect(await reset.request("auth.start")).toMatchObject({
      event: "result",
      signedIn: true,
      generation: 1,
    });
    expect(storeFile(dir)["hostId"]).not.toBe(hostId);
    await reset.close();
  }, 20_000);

  it("isolates accounts with the same email and refuses a different client process", async () => {
    const dir = tempDir();
    const a = new HostProcess(SYNTHETIC_MAIN, syntheticEnv(dir));
    await a.hello();
    await a.request("auth.start");
    await a.request("auth.refresh");
    await a.close();

    // Same email, different validated subject: a separate record,
    // and refreshing it does not touch account A.
    const b = new HostProcess(
      SYNTHETIC_MAIN,
      syntheticEnv(dir, { GLOTTERFLY_SYNTHETIC_SUBJECT: SUBJECT_B }),
    );
    await b.hello();
    expect(await b.request("status")).toMatchObject({ signedIn: true, generation: 2 });
    expect(await b.request("auth.start")).toMatchObject({
      event: "result",
      signedIn: true,
      generation: 1,
    });
    expect(await b.request("auth.refresh")).toMatchObject({
      event: "result",
      outcome: "refreshed",
      generation: 2,
    });
    await b.close();
    const file = storeFile(dir);
    expect(file["accounts"]).toEqual([
      {
        clientId: CLIENT,
        subject: SUBJECT_A,
        generation: 3,
        state: "signed_out",
        refreshCount: 1,
      },
      {
        clientId: CLIENT,
        subject: SUBJECT_B,
        generation: 2,
        state: "active",
        refreshCount: 1,
      },
    ]);
    expect(JSON.stringify(file)).not.toContain(EMAIL);

    // Different issued client, same subject and same email: fails
    // closed and leaves the store byte-identical.
    const before = readFileSync(join(dir, SYNTHETIC_STORE_FILENAME), "utf8");
    const other = new HostProcess(
      SYNTHETIC_MAIN,
      syntheticEnv(dir, { GLOTTERFLY_SYNTHETIC_CLIENT_ID: "other-client" }),
    );
    expect(await other.hello()).toMatchObject({
      signedIn: false,
      accountState: "unavailable",
    });
    expect(await other.request("auth.start")).toMatchObject({
      event: "error",
      terminal: "failed_before_start",
      code: "store_unavailable",
    });
    expect(await other.request("logout")).toMatchObject({
      event: "error",
      terminal: "outcome_unknown",
      code: "logout_outcome_unknown",
    });
    expect(readFileSync(join(dir, SYNTHETIC_STORE_FILENAME), "utf8")).toBe(before);
    const wire = JSON.stringify([...a.messages, ...b.messages, ...other.messages]);
    expect(wire).not.toContain(EMAIL);
    expect(wire).not.toContain(SUBJECT_A);
    expect(wire).not.toContain(SUBJECT_B);
    await other.close();
  }, 20_000);

  it("keeps logout truthful against an overlapping refresh and stale sign-in", async () => {
    const dir = tempDir();
    const counter = join(dir, "refresh-counter.txt");
    const setup = new HostProcess(SYNTHETIC_MAIN, syntheticEnv(dir));
    await setup.hello();
    await setup.request("auth.start");
    await setup.close();

    const owner = new HostProcess(
      SYNTHETIC_MAIN,
      syntheticEnv(dir, {
        GLOTTERFLY_SYNTHETIC_REFRESH_DELAY_MS: "900",
        GLOTTERFLY_SYNTHETIC_REFRESH_COUNTER_FILE: counter,
      }),
    );
    const other = new HostProcess(
      SYNTHETIC_MAIN,
      syntheticEnv(dir, {
        GLOTTERFLY_SYNTHETIC_LOCK_TIMEOUT_MS: "250",
        GLOTTERFLY_SYNTHETIC_SUBJECT: SUBJECT_B,
      }),
    );
    await owner.hello();
    await other.hello();
    const refresh = owner.request("auth.refresh");
    await waitFor(() => counterLines(counter) === 1);
    // Logout and account switch cannot claim success while the
    // refresh writer holds the lock.
    expect(await other.request("logout")).toMatchObject({
      event: "error",
      terminal: "outcome_unknown",
      code: "logout_outcome_unknown",
    });
    expect(await other.request("auth.start")).toMatchObject({
      event: "error",
      terminal: "failed_before_start",
      code: "store_lock_contended",
    });
    expect(await refresh).toMatchObject({ event: "result", outcome: "refreshed" });
    // After the refresh commits, logout clears the new generation
    // and no stale authority can refresh it back to life.
    expect(await other.request("logout")).toMatchObject({
      event: "result",
      signedIn: false,
      outcome: "cleared",
      generation: 3,
    });
    expect(await owner.request("auth.refresh")).toMatchObject({
      event: "error",
      terminal: "failed_before_start",
      code: "not_signed_in",
    });
    expect(counterLines(counter)).toBe(1);
    await owner.close();
    await other.close();
  }, 20_000);

  it("bounds cancellation of a refresh waiting on another process lock", async () => {
    const dir = tempDir();
    const counter = join(dir, "refresh-counter.txt");
    const setup = new HostProcess(SYNTHETIC_MAIN, syntheticEnv(dir));
    await setup.hello();
    await setup.request("auth.start");
    await setup.close();

    const owner = new HostProcess(
      SYNTHETIC_MAIN,
      syntheticEnv(dir, {
        GLOTTERFLY_SYNTHETIC_REFRESH_DELAY_MS: "1200",
        GLOTTERFLY_SYNTHETIC_REFRESH_COUNTER_FILE: counter,
      }),
    );
    const waiter = new HostProcess(
      SYNTHETIC_MAIN,
      syntheticEnv(dir, {
        GLOTTERFLY_SYNTHETIC_LOCK_TIMEOUT_MS: "5000",
        GLOTTERFLY_SYNTHETIC_REFRESH_COUNTER_FILE: counter,
      }),
    );
    await owner.hello();
    await waiter.hello();
    const ownerRefresh = owner.request("auth.refresh");
    await waitFor(() => counterLines(counter) === 1);
    const waiterRefresh = waiter.request("auth.refresh");
    const started = Date.now();
    expect(await waiter.request("auth.cancel")).toMatchObject({
      event: "result",
      outcome: "cancelled",
    });
    expect(await waiterRefresh).toMatchObject({
      event: "error",
      terminal: "cancelled",
      code: "auth_cancelled",
    });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(counterLines(counter)).toBe(1);
    expect(await ownerRefresh).toMatchObject({ event: "result", outcome: "refreshed" });
    await owner.close();
    await waiter.close();
  }, 20_000);

  it("bounds a hung refresh, then recovers only through fresh sign-in", async () => {
    const dir = tempDir();
    const counter = join(dir, "refresh-counter.txt");
    const host = new HostProcess(
      SYNTHETIC_MAIN,
      syntheticEnv(dir, {
        GLOTTERFLY_SYNTHETIC_REFRESH_MODE: "hang",
        GLOTTERFLY_SYNTHETIC_OPERATION_TIMEOUT_MS: "300",
        GLOTTERFLY_SYNTHETIC_REFRESH_COUNTER_FILE: counter,
      }),
    );
    await host.hello();
    await host.request("auth.start");
    const started = Date.now();
    expect(await host.request("auth.refresh")).toMatchObject({
      event: "error",
      terminal: "outcome_unknown",
      code: "refresh_outcome_unknown",
    });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(await host.request("status")).toMatchObject({
      signedIn: false,
      accountState: "uncertain_requires_relogin",
      requiresRelogin: true,
    });
    expect(await host.request("auth.refresh")).toMatchObject({
      event: "error",
      code: "requires_relogin",
    });
    expect(counterLines(counter)).toBe(1);
    expect(await host.request("auth.start")).toMatchObject({
      event: "result",
      signedIn: true,
      accountState: "signed_in",
    });
    await host.close();
  }, 20_000);

  it("clears locally on revocation and requires fresh sign-in afterwards", async () => {
    const dir = tempDir();
    const host = new HostProcess(
      SYNTHETIC_MAIN,
      syntheticEnv(dir, { GLOTTERFLY_SYNTHETIC_REFRESH_MODE: "revoked" }),
    );
    await host.hello();
    await host.request("auth.start");
    expect(await host.request("auth.refresh")).toMatchObject({
      event: "result",
      outcome: "revoked",
      signedIn: false,
      generation: 2,
    });
    expect(await host.request("status")).toMatchObject({
      signedIn: false,
      accountState: "signed_out",
    });
    expect(await host.request("auth.refresh")).toMatchObject({
      event: "error",
      code: "not_signed_in",
    });
    expect(await host.request("auth.start")).toMatchObject({
      event: "result",
      signedIn: true,
      generation: 3,
    });
    expect(storeFile(dir)["accounts"]).toEqual([
      {
        clientId: CLIENT,
        subject: SUBJECT_A,
        generation: 3,
        state: "active",
        refreshCount: 0,
      },
    ]);
    await host.close();
  }, 20_000);

  it("fails closed in the host when the disposable store is malformed", async () => {
    const dir = tempDir();
    const setup = new HostProcess(SYNTHETIC_MAIN, syntheticEnv(dir));
    await setup.hello();
    await setup.request("auth.start");
    await setup.close();
    const path = join(dir, SYNTHETIC_STORE_FILENAME);
    writeFileSync(path, '{"version":1,"kind":', "utf8");
    const corrupted = readFileSync(path, "utf8");

    const host = new HostProcess(SYNTHETIC_MAIN, syntheticEnv(dir));
    expect(await host.hello()).toMatchObject({
      signedIn: false,
      accountState: "unavailable",
    });
    expect(await host.request("status")).toMatchObject({
      signedIn: false,
      accountState: "unavailable",
    });
    expect(await host.request("auth.start")).toMatchObject({
      event: "error",
      terminal: "failed_before_start",
      code: "store_unavailable",
    });
    expect(await host.request("auth.refresh")).toMatchObject({
      event: "error",
      terminal: "failed_before_start",
      code: "store_unavailable",
    });
    expect(await host.request("logout")).toMatchObject({
      event: "error",
      terminal: "outcome_unknown",
      code: "logout_outcome_unknown",
    });
    expect(readFileSync(path, "utf8")).toBe(corrupted);
    await host.close();
  }, 20_000);
});
