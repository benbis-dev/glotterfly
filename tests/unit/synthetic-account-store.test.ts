import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  SYNTHETIC_STORE_FILENAME,
  SyntheticAccountStore,
  SyntheticAccountStoreError,
  type SyntheticRefreshSimulation,
} from "../../packages/native-host/src/synthetic-account-store";

// Core synthetic account store witness suite, split part 1 of 2.
// Everything here is synthetic and disposable: fixture identities, a
// temporary directory per test, simulated refresh steps and no
// provider, credential, token or real account. The store is not
// wired into any entrypoint, host session or IPC surface yet; that
// integration is the dependent second part. The multiprocess test
// spawns a real child Node process that imports the store module
// directly, with no host or IPC involved, to prove the process lock
// boundary before any integration exists.

const CLIENT = "synthetic-client";
const SUBJECT_A = "synthetic-subject-a";
const SUBJECT_B = "synthetic-subject-b";
const EMAIL = "same-person@example.invalid";
const STORE_MODULE_URL = new URL(
  "../../packages/native-host/src/synthetic-account-store.ts",
  import.meta.url,
).href;

const tempDirs: string[] = [];
const children: ChildProcess[] = [];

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

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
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

/**
 * Real child-process witness for a post-rename durability failure.
 * The child signs in, then intercepts the actual directory fsync
 * calls of the refresh commit: the fence directory fsync before the
 * rename succeeds, the directory fsync after the rename throws
 * EIO. No store source is modified. The refresh must report
 * outcome_unknown with the renamed generation visible in the file.
 */
async function runPostRenameDurabilityChild(
  directory: string,
): Promise<{ outcome: string; generation: number; directoryFsyncs: number }> {
  const fixture = join(directory, "child-durability-worker.ts");
  writeFileSync(
    fixture,
    [
      'import fs from "node:fs";',
      'import { syncBuiltinESMExports } from "node:module";',
      'import { join } from "node:path";',
      `import { SyntheticAccountStore } from ${JSON.stringify(STORE_MODULE_URL)};`,
      "const [directory, clientId, subject] = process.argv.slice(2);",
      "const store = new SyntheticAccountStore({ directory, expectedClientId: clientId });",
      "const signedIn = await store.signIn({ clientId, subject });",
      "let armed = false;",
      "let directoryFsyncs = 0;",
      "const original = fs.fsyncSync;",
      "fs.fsyncSync = (fd) => {",
      "  if (armed && fs.fstatSync(fd).isDirectory()) {",
      "    directoryFsyncs += 1;",
      "    if (directoryFsyncs === 2) {",
      "      armed = false;",
      '      const error = new Error("synthetic EIO");',
      '      error.code = "EIO";',
      "      throw error;",
      "    }",
      "  }",
      "  return original(fd);",
      "};",
      "syncBuiltinESMExports();",
      "const result = await store.refresh(signedIn.authority, async () => {",
      "  armed = true;",
      '  return "ok";',
      "});",
      "fs.fsyncSync = original;",
      "syncBuiltinESMExports();",
      "fs.writeFileSync(",
      '  join(directory, "child-result.json"),',
      "  JSON.stringify({",
      "    outcome: result.outcome,",
      "    generation: result.generation,",
      "    directoryFsyncs,",
      "  }),",
      '  "utf8",',
      ");",
      "",
    ].join("\n"),
    "utf8",
  );
  const child = spawn(process.execPath, [fixture, directory, CLIENT, SUBJECT_A], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const code = await Promise.race([
    new Promise<number | null>((resolve) => {
      child.on("exit", (exitCode) => {
        resolve(exitCode);
      });
    }),
    new Promise<null>((resolve) => {
      setTimeout(() => {
        resolve(null);
      }, 10_000);
    }),
  ]);
  expect(code, stderr).toBe(0);
  return JSON.parse(readFileSync(join(directory, "child-result.json"), "utf8")) as {
    outcome: string;
    generation: number;
    directoryFsyncs: number;
  };
}

interface FenceRecoveryAttempt {
  outcome: string;
  generation: number | null;
  events: string[];
  fence: boolean;
  storeFile: boolean;
}

/**
 * Real child-process witness for a pre-rename fence durability
 * failure. The first sign-in on an absent store creates the fence
 * but its directory fsync throws EIO, leaving a visible fence and
 * no state file. A recovery sign-in under the same failure must
 * resync the directory for that existing fence and fail before any
 * rename, because the fence entry itself may not be durable yet.
 * Once directory fsync is healthy, recovery order is directory
 * fsync, rename, directory fsync. No store source is modified.
 */
async function runPreRenameFenceRecoveryChild(directory: string): Promise<{
  first: FenceRecoveryAttempt;
  repeated: FenceRecoveryAttempt;
  healthy: FenceRecoveryAttempt;
  status: string;
}> {
  const fixture = join(directory, "child-fence-recovery-worker.ts");
  writeFileSync(
    fixture,
    [
      'import fs from "node:fs";',
      'import { syncBuiltinESMExports } from "node:module";',
      'import { join } from "node:path";',
      `import { SyntheticAccountStore } from ${JSON.stringify(STORE_MODULE_URL)};`,
      "const [directory, clientId, subject] = process.argv.slice(2);",
      "const store = new SyntheticAccountStore({ directory, expectedClientId: clientId });",
      "let failDirectoryFsync = true;",
      "let events = [];",
      "const originalFsync = fs.fsyncSync;",
      "const originalRename = fs.renameSync;",
      "fs.fsyncSync = (fd) => {",
      "  if (fs.fstatSync(fd).isDirectory()) {",
      "    if (failDirectoryFsync) {",
      '      events.push("dir-fsync-eio");',
      '      const error = new Error("synthetic EIO");',
      '      error.code = "EIO";',
      "      throw error;",
      "    }",
      '    events.push("dir-fsync-ok");',
      "  }",
      "  return originalFsync(fd);",
      "};",
      "fs.renameSync = (from, to) => {",
      '  events.push("rename");',
      "  return originalRename(from, to);",
      "};",
      "syncBuiltinESMExports();",
      "const attempt = async () => {",
      "  events = [];",
      "  const snapshot = (outcome, generation) => ({",
      "    outcome,",
      "    generation,",
      "    events,",
      '    fence: fs.existsSync(join(directory, "synthetic-account-store.uncertain")),',
      '    storeFile: fs.existsSync(join(directory, "synthetic-account-store.json")),',
      "  });",
      "  try {",
      "    const result = await store.signIn({ clientId, subject });",
      '    return snapshot("signed_in", result.generation);',
      "  } catch (error) {",
      '    return snapshot(error.code ?? "error", null);',
      "  }",
      "};",
      "const first = await attempt();",
      "const repeated = await attempt();",
      "failDirectoryFsync = false;",
      "const healthy = await attempt();",
      "fs.fsyncSync = originalFsync;",
      "fs.renameSync = originalRename;",
      "syncBuiltinESMExports();",
      "fs.writeFileSync(",
      '  join(directory, "child-result.json"),',
      "  JSON.stringify({ first, repeated, healthy, status: store.status().state }),",
      '  "utf8",',
      ");",
      "",
    ].join("\n"),
    "utf8",
  );
  const child = spawn(process.execPath, [fixture, directory, CLIENT, SUBJECT_A], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const code = await Promise.race([
    new Promise<number | null>((resolve) => {
      child.on("exit", (exitCode) => {
        resolve(exitCode);
      });
    }),
    new Promise<null>((resolve) => {
      setTimeout(() => {
        resolve(null);
      }, 10_000);
    }),
  ]);
  expect(code, stderr).toBe(0);
  return JSON.parse(readFileSync(join(directory, "child-result.json"), "utf8")) as {
    first: FenceRecoveryAttempt;
    repeated: FenceRecoveryAttempt;
    healthy: FenceRecoveryAttempt;
    status: string;
  };
}

interface FencedTicketSnapshot {
  state: string;
  revision: number;
  generation: number;
  authorityNull: boolean;
  requiresRelogin: boolean;
  fence: boolean;
}

interface FencedTicketResult {
  mode: string;
  initialGeneration: number;
  ticketRevision: number;
  failedCode: string;
  simulations: number;
  afterFailure: FencedTicketSnapshot;
  oldCommitCode: string;
  fileUnchanged: boolean;
  afterOldCommit: FencedTicketSnapshot;
  beginAfterFailureCode: string;
  recoveryCode: string;
  recoveryGeneration: number | null;
  recoveryOutcome: string | null;
  afterRecovery: FencedTicketSnapshot;
  oldCommitAfterRecoveryCode: string;
  freshGeneration: number;
  final: FencedTicketSnapshot;
}

/**
 * Real child-process witness for a delayed ticket minted before a
 * durability fence appears. The child signs in, begins a delayed
 * attempt at revision 1, then the first directory fsync of an
 * explicit logout or a refresh pending write throws EIO before
 * any rename, leaving the fence at the ticket revision with
 * uncertain status. The old ticket must refuse without mutating
 * the file or clearing the fence, beginning a new attempt must
 * refuse too, and only fresh immediate sign-in or sign-out
 * recovers, after which the old ticket is stale and a fresh
 * ticket commits. No store source is modified.
 */
async function runFencedTicketChild(
  directory: string,
  mode: "failed-logout-signin" | "failed-logout-signout" | "failed-refresh-signin",
): Promise<FencedTicketResult> {
  const fixture = join(directory, "child-fenced-ticket-worker.ts");
  writeFileSync(
    fixture,
    [
      'import fs from "node:fs";',
      'import { syncBuiltinESMExports } from "node:module";',
      'import { join } from "node:path";',
      `import { SyntheticAccountStore } from ${JSON.stringify(STORE_MODULE_URL)};`,
      "const [directory, clientId, subject, mode] = process.argv.slice(2);",
      "const store = new SyntheticAccountStore({ directory, expectedClientId: clientId });",
      "const identity = { clientId, subject };",
      "const signedIn = await store.signIn(identity);",
      "const attempt = await store.beginSignIn();",
      "let failNextDirectoryFsync = false;",
      "let simulations = 0;",
      "const original = fs.fsyncSync;",
      "fs.fsyncSync = (fd) => {",
      "  if (failNextDirectoryFsync && fs.fstatSync(fd).isDirectory()) {",
      "    failNextDirectoryFsync = false;",
      '    const error = new Error("synthetic EIO");',
      '    error.code = "EIO";',
      "    throw error;",
      "  }",
      "  return original(fd);",
      "};",
      "syncBuiltinESMExports();",
      "const codeOf = async (run) => {",
      "  try {",
      '    return { code: "ok", result: await run() };',
      "  } catch (error) {",
      '    return { code: error.code ?? "error", result: null };',
      "  }",
      "};",
      "const snapshot = () => {",
      "  const status = store.status();",
      "  return {",
      "    state: status.state,",
      "    revision: status.revision,",
      "    generation: status.generation,",
      "    authorityNull: status.authority === null,",
      "    requiresRelogin: status.requiresRelogin,",
      '    fence: fs.existsSync(join(directory, "synthetic-account-store.uncertain")),',
      "  };",
      "};",
      "failNextDirectoryFsync = true;",
      'const failed = mode.startsWith("failed-logout")',
      "  ? await codeOf(() => store.signOut())",
      "  : await codeOf(() =>",
      "      store.refresh(signedIn.authority, async () => {",
      "        simulations += 1;",
      '        return "ok";',
      "      }),",
      "    );",
      "failNextDirectoryFsync = false;",
      "const afterFailure = snapshot();",
      'const fileBefore = fs.readFileSync(join(directory, "synthetic-account-store.json"), "utf8");',
      "const oldCommit = await codeOf(() => store.commitSignIn(identity, attempt));",
      'const fileAfter = fs.readFileSync(join(directory, "synthetic-account-store.json"), "utf8");',
      "const afterOldCommit = snapshot();",
      "const beginAfterFailure = await codeOf(() => store.beginSignIn());",
      'const recovery = mode.endsWith("signout")',
      "  ? await codeOf(() => store.signOut())",
      "  : await codeOf(() => store.signIn(identity));",
      "const afterRecovery = snapshot();",
      "const oldCommitAfterRecovery = await codeOf(() => store.commitSignIn(identity, attempt));",
      "const freshAttempt = await store.beginSignIn();",
      "const fresh = await store.commitSignIn(identity, freshAttempt);",
      "fs.fsyncSync = original;",
      "syncBuiltinESMExports();",
      "fs.writeFileSync(",
      '  join(directory, "child-result.json"),',
      "  JSON.stringify({",
      "    mode,",
      "    initialGeneration: signedIn.generation,",
      "    ticketRevision: attempt.revision,",
      "    failedCode: failed.code,",
      "    simulations,",
      "    afterFailure,",
      "    oldCommitCode: oldCommit.code,",
      "    fileUnchanged: fileBefore === fileAfter,",
      "    afterOldCommit,",
      "    beginAfterFailureCode: beginAfterFailure.code,",
      "    recoveryCode: recovery.code,",
      "    recoveryGeneration: recovery.result?.generation ?? null,",
      "    recoveryOutcome: recovery.result?.outcome ?? null,",
      "    afterRecovery,",
      "    oldCommitAfterRecoveryCode: oldCommitAfterRecovery.code,",
      "    freshGeneration: fresh.generation,",
      "    final: snapshot(),",
      "  }),",
      '  "utf8",',
      ");",
      "",
    ].join("\n"),
    "utf8",
  );
  const child = spawn(process.execPath, [fixture, directory, CLIENT, SUBJECT_A, mode], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const code = await Promise.race([
    new Promise<number | null>((resolve) => {
      child.on("exit", (exitCode) => {
        resolve(exitCode);
      });
    }),
    new Promise<null>((resolve) => {
      setTimeout(() => {
        resolve(null);
      }, 10_000);
    }),
  ]);
  expect(code, stderr).toBe(0);
  return JSON.parse(
    readFileSync(join(directory, "child-result.json"), "utf8"),
  ) as FencedTicketResult;
}

afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null) child.kill("SIGKILL");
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
    const attempt = await store.beginSignIn();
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
      store.commitSignIn({ clientId: CLIENT, subject: SUBJECT_A }, attempt),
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

  it("fences pending sign-ins on explicit logout from absent and already signed-out states", async () => {
    // Absent store: beginning an attempt durably creates the
    // signed-out store, so the ticket carries a real epoch and
    // revision, never the null epoch and revision 0 of the absent
    // snapshot. An explicit logout then advances the fence and the
    // ticket commits stale.
    const absentDir = tempDir();
    const absent = makeStore(absentDir);
    expect(absent.status()).toMatchObject({ revision: 0, hostId: null, hostBound: false });
    const absentAttempt = await absent.beginSignIn();
    expect(absentAttempt.hostId).toBe(absent.status().hostId);
    expect(absentAttempt.revision).toBe(absent.status().revision);
    expect(absentAttempt.revision).toBeGreaterThan(0);
    expect(absent.status()).toMatchObject({ state: "signed_out", hostBound: true });
    expect(await absent.signOut()).toEqual({ outcome: "already_signed_out", generation: 0 });
    expect(absent.status().revision).toBeGreaterThan(absentAttempt.revision);
    await expect(
      absent.commitSignIn({ clientId: CLIENT, subject: SUBJECT_A }, absentAttempt),
    ).rejects.toMatchObject({ code: "stale_revision" });
    expect(absent.status().state).toBe("signed_out");
    // A fresh attempt begun after the logout still commits.
    const freshAttempt = await absent.beginSignIn();
    await absent.commitSignIn({ clientId: CLIENT, subject: SUBJECT_A }, freshAttempt);
    expect(absent.status().state).toBe("signed_in");

    // Already signed out after a prior logout: a second explicit
    // logout fences an attempt begun before it.
    const dir = tempDir();
    const store = makeStore(dir);
    await store.signIn({ clientId: CLIENT, subject: SUBJECT_A });
    await store.signOut();
    const attempt = await store.beginSignIn();
    expect(await store.signOut()).toEqual({ outcome: "already_signed_out", generation: 0 });
    expect(store.status().revision).toBeGreaterThan(attempt.revision);
    await expect(
      store.commitSignIn({ clientId: CLIENT, subject: SUBJECT_A }, attempt),
    ).rejects.toMatchObject({ code: "stale_revision" });
    expect(store.status().state).toBe("signed_out");
  });

  it("binds authority and the sign-in fence to the host installation epoch", async () => {
    const dir = tempDir();
    const store = makeStore(dir);
    const first = await store.signIn({ clientId: CLIENT, subject: SUBJECT_A });
    const oldAttempt = await store.beginSignIn();
    expect(first.authority.hostId).toBe(oldAttempt.hostId);

    // Documented reset: delete the disposable directory. A pending
    // sign-in fenced to the old installation cannot commit into the
    // absent store, and the same client and subject signing in to
    // the freshly created host gets a distinct epoch at the same
    // generation.
    rmSync(dir, { recursive: true, force: true });
    await expect(
      store.commitSignIn({ clientId: CLIENT, subject: SUBJECT_A }, oldAttempt),
    ).rejects.toMatchObject({ code: "stale_revision" });
    const recreated = await store.signIn({ clientId: CLIENT, subject: SUBJECT_A });
    expect(recreated.generation).toBe(1);
    expect(recreated.authority.hostId).not.toBe(first.authority.hostId);
    expect(recreated.authority).not.toEqual(first.authority);

    // The old authority cannot refresh the new host, and the
    // simulation never runs for it.
    let simulations = 0;
    await expect(
      store.refresh(first.authority, () => {
        simulations += 1;
        return Promise.resolve("ok");
      }),
    ).rejects.toMatchObject({ code: "stale_generation" });
    expect(simulations).toBe(0);
    // Positive control: the new host authority refreshes.
    await expect(
      store.refresh(recreated.authority, () => Promise.resolve("ok")),
    ).resolves.toMatchObject({ outcome: "refreshed", generation: 2 });
  });

  it("refuses partial and null-epoch tickets across reset histories", async () => {
    const identity = { clientId: CLIENT, subject: SUBJECT_A };

    // History one: sign in, retain only the revision, reset, and a
    // new host signs the same subject in at the same revision. The
    // retained revision alone, and the complete ticket minted
    // under the old epoch, both refuse instead of committing
    // generation 2 into the new installation.
    const dir = tempDir();
    const store = makeStore(dir);
    await store.signIn(identity);
    const oldAttempt = await store.beginSignIn();
    expect(oldAttempt.revision).toBe(1);
    rmSync(dir, { recursive: true, force: true });
    const recreated = await store.signIn(identity);
    expect(recreated.generation).toBe(1);
    expect(store.status().revision).toBe(oldAttempt.revision);
    expect(store.status().hostId).not.toBe(oldAttempt.hostId);
    await expect(store.commitSignIn(identity, oldAttempt)).rejects.toMatchObject({
      code: "stale_revision",
    });
    await expect(
      store.commitSignIn(identity, { revision: oldAttempt.revision } as never),
    ).rejects.toMatchObject({ code: "stale_revision" });
    await expect(
      store.commitSignIn(identity, { hostId: oldAttempt.hostId } as never),
    ).rejects.toMatchObject({ code: "stale_revision" });
    expect(store.status()).toMatchObject({ state: "signed_in", generation: 1 });
    // Positive control: a fresh ticket from the new host commits.
    const freshAttempt = await store.beginSignIn();
    const recommitted = await store.commitSignIn(identity, freshAttempt);
    expect(recommitted.generation).toBe(2);

    // History two: an absent snapshot carries revision 0 and a null
    // epoch. Beginning the attempt mints a durable epoch instead,
    // an explicit logout fences that ticket, and after the
    // documented reset neither the ticket nor the old null-epoch
    // snapshot value commits into the absent store.
    const absentDir = tempDir();
    const absent = makeStore(absentDir);
    const absentSnapshot = absent.status();
    expect(absentSnapshot).toMatchObject({ revision: 0, hostId: null });
    const absentAttempt = await absent.beginSignIn();
    expect(absentAttempt.hostId).not.toBeNull();
    expect(await absent.signOut()).toEqual({ outcome: "already_signed_out", generation: 0 });
    rmSync(absentDir, { recursive: true, force: true });
    await expect(absent.commitSignIn(identity, absentAttempt)).rejects.toMatchObject({
      code: "stale_revision",
    });
    await expect(
      absent.commitSignIn(identity, {
        revision: absentSnapshot.revision,
        hostId: absentSnapshot.hostId,
      } as never),
    ).rejects.toMatchObject({ code: "stale_revision" });
    expect(absent.status()).toMatchObject({ state: "signed_out", hostBound: false });
    // Positive control: a fresh begin and commit after reset works.
    const resetAttempt = await absent.beginSignIn();
    const signedIn = await absent.commitSignIn(identity, resetAttempt);
    expect(signedIn.generation).toBe(1);
    expect(absent.status().state).toBe("signed_in");
  });

  it("never lets a ticket minted before a durability fence clear failed logout or refresh state", async () => {
    // Transition matrix, fenced cells: a ticket begun before a
    // failed logout or a failed refresh pending write, where the
    // first directory fsync throws EIO before any rename, stays
    // at the ticket revision under the fence. The old ticket and
    // a new begin both refuse with no mutation; recovery is only
    // a fresh immediate sign-in or sign-out, after which the old
    // ticket is stale and a fresh ticket commits.
    const modes = [
      "failed-logout-signin",
      "failed-logout-signout",
      "failed-refresh-signin",
    ] as const;
    for (const mode of modes) {
      const dir = tempDir();
      const result = await runFencedTicketChild(dir, mode);
      expect(result, mode).toMatchObject({
        mode,
        initialGeneration: 1,
        ticketRevision: 1,
        failedCode: "store_write_unknown",
        simulations: 0,
        oldCommitCode: "requires_relogin",
        fileUnchanged: true,
        beginAfterFailureCode: "requires_relogin",
        recoveryCode: "ok",
        recoveryGeneration: 2,
        oldCommitAfterRecoveryCode: "stale_revision",
        freshGeneration: 3,
      });
      expect(result.afterFailure, mode).toEqual({
        state: "uncertain_requires_relogin",
        revision: 1,
        generation: 1,
        authorityNull: true,
        requiresRelogin: true,
        fence: true,
      });
      expect(result.afterOldCommit, mode).toEqual(result.afterFailure);
      if (mode === "failed-logout-signout") {
        expect(result.recoveryOutcome, mode).toBe("cleared");
        expect(result.afterRecovery, mode).toEqual({
          state: "signed_out",
          revision: 3,
          generation: 0,
          authorityNull: true,
          requiresRelogin: false,
          fence: false,
        });
      } else {
        expect(result.afterRecovery, mode).toEqual({
          state: "signed_in",
          revision: 2,
          generation: 2,
          authorityNull: false,
          requiresRelogin: false,
          fence: false,
        });
      }
      expect(result.final, mode).toMatchObject({
        state: "signed_in",
        generation: 3,
        fence: false,
      });
    }
  });

  it("fences delayed tickets across settled logout and refresh transitions", async () => {
    const identity = { clientId: CLIENT, subject: SUBJECT_A };

    // Successful logout: the ticket begun before it is stale, a
    // fresh ticket begun after it commits, and the old ticket
    // stays stale after that recovery commit.
    {
      const store = makeStore(tempDir());
      await store.signIn(identity);
      const attempt = await store.beginSignIn();
      await store.signOut();
      await expect(store.commitSignIn(identity, attempt)).rejects.toMatchObject({
        code: "stale_revision",
      });
      expect(store.status().state).toBe("signed_out");
      const fresh = await store.beginSignIn();
      expect((await store.commitSignIn(identity, fresh)).generation).toBe(3);
      await expect(store.commitSignIn(identity, attempt)).rejects.toMatchObject({
        code: "stale_revision",
      });
    }

    // Successful and revoked refresh: each advances the revision,
    // so the ticket begun before it is stale and a fresh ticket
    // begun after it commits the next generation.
    for (const outcome of ["ok", "revoked"] as const) {
      const store = makeStore(tempDir());
      const signedIn = await store.signIn(identity);
      const attempt = await store.beginSignIn();
      await store.refresh(signedIn.authority, () => Promise.resolve(outcome));
      await expect(store.commitSignIn(identity, attempt), outcome).rejects.toMatchObject({
        code: "stale_revision",
      });
      expect(store.status().generation, outcome).toBe(outcome === "ok" ? 2 : 0);
      const fresh = await store.beginSignIn();
      expect((await store.commitSignIn(identity, fresh)).generation, outcome).toBe(3);
    }

    // Unknown and cancelled refresh settle uncertain with no
    // fence: the ticket begun before the refresh is stale, and
    // a fresh attempt begun after the settled uncertainty is
    // the recovery commit.
    for (const outcome of ["unknown", "cancelled"] as const) {
      const dir = tempDir();
      const store = makeStore(dir);
      const signedIn = await store.signIn(identity);
      const attempt = await store.beginSignIn();
      if (outcome === "unknown") {
        await store.refresh(signedIn.authority, () => Promise.resolve("unknown"));
      } else {
        const controller = new AbortController();
        const pending = store.refresh(
          signedIn.authority,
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
        await expect(pending).resolves.toMatchObject({ outcome: "cancelled" });
      }
      expect(store.status(), outcome).toMatchObject({
        state: "uncertain_requires_relogin",
        authority: null,
      });
      expect(readdirSync(dir), outcome).not.toContain("synthetic-account-store.uncertain");
      await expect(store.commitSignIn(identity, attempt), outcome).rejects.toMatchObject({
        code: "stale_revision",
      });
      const fresh = await store.beginSignIn();
      expect((await store.commitSignIn(identity, fresh)).generation, outcome).toBe(3);
      expect(store.status().state, outcome).toBe("signed_in");
    }

    // Reset to an absent store: the old ticket cannot commit
    // into it, and a fresh begin and commit after reset works.
    {
      const dir = tempDir();
      const store = makeStore(dir);
      await store.signIn(identity);
      const attempt = await store.beginSignIn();
      rmSync(dir, { recursive: true, force: true });
      await expect(store.commitSignIn(identity, attempt)).rejects.toMatchObject({
        code: "stale_revision",
      });
      expect(store.status()).toMatchObject({ state: "signed_out", hostBound: false });
      const fresh = await store.beginSignIn();
      expect((await store.commitSignIn(identity, fresh)).generation).toBe(1);
    }
  });

  it("settles cancelled when cancellation lands after the refresh step settles", async () => {
    const dir = tempDir();
    const store = makeStore(dir);
    const signedIn = await store.signIn({ clientId: CLIENT, subject: SUBJECT_A });
    const controller = new AbortController();
    // The simulated step resolves ok and queues the abort as a
    // microtask, so cancellation lands after the bounded wait
    // settles but before the refresh continuation commits.
    const result = await store.refresh(
      signedIn.authority,
      () => {
        queueMicrotask(() => {
          controller.abort();
        });
        return Promise.resolve("ok");
      },
      { signal: controller.signal },
    );
    expect(result).toEqual({ outcome: "cancelled", generation: 1, requiresRelogin: true });
    expect(store.status()).toMatchObject({
      state: "uncertain_requires_relogin",
      signedIn: false,
      requiresRelogin: true,
      authority: null,
    });
  });

  it("fails closed when a lock waiter wakes after its deadline and the lock is gone", async () => {
    const dir = tempDir();
    const store = makeStore(dir);
    await store.signIn({ clientId: CLIENT, subject: SUBJECT_A });
    const lockPath = join(dir, "synthetic-account-store.lock");
    writeFileSync(lockPath, "other-owner\n", "utf8");
    const waiter = makeStore(dir, { lockTimeoutMs: 15 });
    const waiting = waiter.signOut();
    // Hold the event loop well past the waiter's deadline so its
    // poll timer wakes late, then remove the lock before it can
    // retry. The late wake must fail closed, not acquire and commit.
    const blockedUntil = Date.now() + 65;
    while (Date.now() < blockedUntil) {
      // Busy hold: timers cannot fire during this loop.
    }
    rmSync(lockPath);
    await expect(waiting).rejects.toMatchObject({ code: "store_lock_contended" });
    expect(store.status()).toMatchObject({ state: "signed_in", signedIn: true, generation: 1 });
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

  it("clears another account's uncertain record on active-account sign-out", async () => {
    const dir = tempDir();
    const store = makeStore(dir);
    const first = await store.signIn({ clientId: CLIENT, subject: SUBJECT_A });
    const unknown = await store.refresh(first.authority, () => Promise.resolve("unknown"));
    expect(unknown).toMatchObject({ outcome: "outcome_unknown", requiresRelogin: true });
    expect(store.status().state).toBe("uncertain_requires_relogin");

    // Signing in as B and then signing out globally must clear A's
    // uncertain record in the same commit, not report cleared and
    // still read uncertain afterwards.
    await store.signIn({ clientId: CLIENT, subject: SUBJECT_B });
    expect(await store.signOut()).toEqual({ outcome: "cleared", generation: 2 });
    expect(store.status()).toMatchObject({
      state: "signed_out",
      signedIn: false,
      requiresRelogin: false,
      authority: null,
    });
    expect(storeFile(dir)["accounts"]).toEqual([
      { clientId: CLIENT, subject: SUBJECT_A, generation: 3, state: "signed_out", refreshCount: 0 },
      { clientId: CLIENT, subject: SUBJECT_B, generation: 2, state: "signed_out", refreshCount: 0 },
    ]);

    // Positive control: a fresh sign-in afterwards works normally.
    const recovered = await store.signIn({ clientId: CLIENT, subject: SUBJECT_A });
    expect(recovered.generation).toBe(4);
    expect(store.status()).toMatchObject({ state: "signed_in", signedIn: true, generation: 4 });
    await expect(
      store.refresh(recovered.authority, () => Promise.resolve("ok")),
    ).resolves.toMatchObject({ outcome: "refreshed", generation: 5 });
  });

  it("keeps a post-rename durability failure fenced across reopen until recovery", async () => {
    // Directory fsync is unavailable on Windows through Node, the
    // documented platform limitation; this witness needs the real
    // post-rename directory fsync to fail.
    if (process.platform === "win32") return;

    // Recovery by fresh sign-in, the requiresRelogin path.
    const dir = tempDir();
    const childResult = await runPostRenameDurabilityChild(dir);
    expect(childResult).toEqual({ outcome: "outcome_unknown", generation: 1, directoryFsyncs: 2 });
    // The rename is visible in the file: generation 2 active, no
    // pending operation. Visible is not durable, so a reopened
    // store must not expose that generation as usable authority.
    expect(storeFile(dir)["pendingOperation"]).toBeNull();
    expect(storeFile(dir)["accounts"]).toEqual([
      { clientId: CLIENT, subject: SUBJECT_A, generation: 2, state: "active", refreshCount: 1 },
    ]);
    expect(readdirSync(dir)).toContain("synthetic-account-store.uncertain");
    const reopened = makeStore(dir);
    const fenced = reopened.status();
    expect(fenced).toMatchObject({
      state: "uncertain_requires_relogin",
      signedIn: false,
      requiresRelogin: true,
      generation: 2,
      authority: null,
    });
    let simulations = 0;
    const simulate: SyntheticRefreshSimulation = () => {
      simulations += 1;
      return Promise.resolve("ok");
    };
    for (const generation of [2, 1]) {
      await expect(
        reopened.refresh(
          {
            clientId: CLIENT,
            subject: SUBJECT_A,
            generation,
            hostId: fenced.hostId ?? "",
          },
          simulate,
        ),
      ).rejects.toMatchObject({ code: "requires_relogin" });
    }
    expect(simulations).toBe(0);

    const recovered = await reopened.signIn({ clientId: CLIENT, subject: SUBJECT_A });
    expect(recovered.generation).toBe(3);
    expect(readdirSync(dir)).not.toContain("synthetic-account-store.uncertain");
    expect(reopened.status()).toMatchObject({ state: "signed_in", signedIn: true, generation: 3 });
    await expect(reopened.refresh(recovered.authority, simulate)).resolves.toMatchObject({
      outcome: "refreshed",
      generation: 4,
    });
    expect(simulations).toBe(1);
    expect(await reopened.signOut()).toEqual({ outcome: "cleared", generation: 5 });
    expect(reopened.status().state).toBe("signed_out");

    // Recovery by sign-out clears the fence the same way.
    const signOutDir = tempDir();
    await runPostRenameDurabilityChild(signOutDir);
    const fencedStore = makeStore(signOutDir);
    expect(fencedStore.status()).toMatchObject({
      state: "uncertain_requires_relogin",
      authority: null,
    });
    expect(await fencedStore.signOut()).toEqual({ outcome: "cleared", generation: 3 });
    expect(readdirSync(signOutDir)).not.toContain("synthetic-account-store.uncertain");
    expect(fencedStore.status()).toMatchObject({
      state: "signed_out",
      requiresRelogin: false,
      authority: null,
    });
    const signedInAgain = await fencedStore.signIn({ clientId: CLIENT, subject: SUBJECT_A });
    expect(signedInAgain.generation).toBe(4);
    expect(fencedStore.status().state).toBe("signed_in");
  });

  it("resyncs an existing fence before a recovery rename", async () => {
    // Directory fsync is unavailable on Windows through Node, the
    // documented platform limitation; this witness needs the real
    // pre-rename directory fsync to fail.
    if (process.platform === "win32") return;

    const dir = tempDir();
    const result = await runPreRenameFenceRecoveryChild(dir);
    // The first failure leaves a visible fence and no state. The
    // repeated failure must stop at resyncing that fence entry,
    // with no rename and still no state file, so a visible active
    // record can never land ahead of a durable fence. Healthy
    // recovery syncs the fence, renames, then syncs again.
    expect(result).toEqual({
      first: {
        outcome: "store_write_unknown",
        generation: null,
        events: ["dir-fsync-eio"],
        fence: true,
        storeFile: false,
      },
      repeated: {
        outcome: "store_write_unknown",
        generation: null,
        events: ["dir-fsync-eio"],
        fence: true,
        storeFile: false,
      },
      healthy: {
        outcome: "signed_in",
        generation: 1,
        events: ["dir-fsync-ok", "rename", "dir-fsync-ok"],
        fence: false,
        storeFile: true,
      },
      status: "signed_in",
    });
    expect(makeStore(dir).status()).toMatchObject({
      state: "signed_in",
      signedIn: true,
      generation: 1,
    });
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

  it("proves the lock boundary across two real processes before any host integration", async () => {
    const dir = tempDir();
    // The child fixture is written into the disposable directory so
    // this slice adds no new repo file for a test-only worker. It
    // imports the store module directly by file URL and runs under
    // Node type stripping, the same way the repo spawns .ts
    // entrypoints. No host, framing or IPC is involved.
    const fixture = join(dir, "child-store-worker.ts");
    writeFileSync(
      fixture,
      [
        'import { existsSync, writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        `import { SyntheticAccountStore } from ${JSON.stringify(STORE_MODULE_URL)};`,
        "const [directory, clientId, subject] = process.argv.slice(2);",
        "const store = new SyntheticAccountStore({",
        "  directory,",
        "  expectedClientId: clientId,",
        "  operationTimeoutMs: 20_000,",
        "});",
        "const signedIn = await store.signIn({ clientId, subject });",
        'const result = await store.refresh(signedIn.authority, async (): Promise<"ok"> => {',
        '  writeFileSync(join(directory, "child-holding-lock"), "ready", "utf8");',
        "  const deadline = Date.now() + 15_000;",
        '  while (!existsSync(join(directory, "release-child"))) {',
        '    if (Date.now() > deadline) throw new Error("release timed out");',
        "    await new Promise((resolve) => setTimeout(resolve, 10));",
        "  }",
        '  return "ok";',
        "});",
        "writeFileSync(",
        '  join(directory, "child-result.json"),',
        "  JSON.stringify(",
        '    result.outcome === "refreshed"',
        "      ? { outcome: result.outcome, generation: result.generation }",
        "      : { outcome: result.outcome },",
        "  ),",
        '  "utf8",',
        ");",
        "",
      ].join("\n"),
      "utf8",
    );
    const child = spawn(process.execPath, [fixture, dir, CLIENT, SUBJECT_A], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const exited = new Promise<number | null>((resolve) => {
      child.on("exit", (code) => {
        resolve(code);
      });
    });

    // The child signs in, starts a refresh and holds the process
    // lock inside its gated simulated step.
    await waitFor(() => existsSync(join(dir, "child-holding-lock")));
    expect(storeFile(dir)["pendingOperation"]).toMatchObject({ kind: "refresh" });

    // This process is a second real writer on the same disposable
    // store: it must fail closed as contended inside its bound and
    // change nothing. The lock is never stolen.
    const parent = makeStore(dir, { lockTimeoutMs: 300 });
    expect(parent.status()).toMatchObject({
      state: "uncertain_requires_relogin",
      signedIn: false,
    });
    const started = Date.now();
    await expect(parent.signOut()).rejects.toMatchObject({ code: "store_lock_contended" });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(storeFile(dir)["pendingOperation"]).toMatchObject({ kind: "refresh" });

    // Release the child: it commits exactly one refresh and the
    // shared state is consistent for this process afterwards.
    writeFileSync(join(dir, "release-child"), "go", "utf8");
    const code = await Promise.race([
      exited,
      new Promise<null>((resolve) => {
        setTimeout(() => {
          resolve(null);
        }, 10_000);
      }),
    ]);
    expect(code, stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "child-result.json"), "utf8")) as unknown).toEqual({
      outcome: "refreshed",
      generation: 2,
    });
    expect(storeFile(dir)["pendingOperation"]).toBeNull();
    expect(parent.status()).toMatchObject({
      state: "signed_in",
      signedIn: true,
      generation: 2,
    });
    expect(await parent.signOut()).toEqual({ outcome: "cleared", generation: 3 });
  });
});
