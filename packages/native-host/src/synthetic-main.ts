import { appendFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { NativeHostSession } from "./host.ts";
import { runNativeHostOverStdio, validateCallerOrigin } from "./stdio-entry.ts";
import {
  SyntheticAccountStore,
  type SyntheticRefreshSimulation,
} from "./synthetic-account-store.ts";

// Synthetic account store entrypoint, slice 4. This is not the
// product host: the launcher and host manifest name main.ts only,
// nothing registers this file, and the product extension does not
// request nativeMessaging. It exists so tests can run two actual
// host processes against one disposable synthetic store through the
// real framing and session code.
//
// All configuration is host-side process environment set by the
// test. No IPC field can supply or alter any of it. The identity is
// a fixture simulating already validated identity output; there is
// no sign-in, provider, credential or token. An optional email value
// in the environment is deliberately not read: email is never an
// account key, never stored and never returned over IPC, which the
// tests witness by giving two accounts the same email.
//
// Required environment:
//   GLOTTERFLY_SYNTHETIC_ACCOUNT_DIR   absolute disposable directory
//   GLOTTERFLY_SYNTHETIC_CLIENT_ID     exact issued client binding
//   GLOTTERFLY_SYNTHETIC_SUBJECT       fixture validated subject
// Optional environment:
//   GLOTTERFLY_SYNTHETIC_EMAIL         deliberately not read, see above
//   GLOTTERFLY_SYNTHETIC_REFRESH_MODE  ok, revoked, unknown or hang
//   GLOTTERFLY_SYNTHETIC_REFRESH_DELAY_MS
//   GLOTTERFLY_SYNTHETIC_REFRESH_COUNTER_FILE
//     absolute file; one line appended per simulated refresh step,
//     so tests can prove a generation was refreshed at most once
//   GLOTTERFLY_SYNTHETIC_LOCK_TIMEOUT_MS
//   GLOTTERFLY_SYNTHETIC_OPERATION_TIMEOUT_MS
// Invalid configuration exits before serving, logging nothing.

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) process.exit(2);
  return value;
}

function boundedEnvInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  if (!/^\d{1,7}$/.test(raw)) process.exit(2);
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) process.exit(2);
  return value;
}

validateCallerOrigin(process.argv);

const directory = requiredEnv("GLOTTERFLY_SYNTHETIC_ACCOUNT_DIR");
if (!isAbsolute(directory)) process.exit(2);
const clientId = requiredEnv("GLOTTERFLY_SYNTHETIC_CLIENT_ID");
const subject = requiredEnv("GLOTTERFLY_SYNTHETIC_SUBJECT");
// GLOTTERFLY_SYNTHETIC_EMAIL is deliberately not read here. Email is
// never an account key, never stored and never returned over IPC.

const refreshMode = process.env["GLOTTERFLY_SYNTHETIC_REFRESH_MODE"] ?? "ok";
if (
  refreshMode !== "ok" &&
  refreshMode !== "revoked" &&
  refreshMode !== "unknown" &&
  refreshMode !== "hang"
) {
  process.exit(2);
}
const refreshDelayMs = boundedEnvInt("GLOTTERFLY_SYNTHETIC_REFRESH_DELAY_MS", 0, 0, 60_000);
const counterFile = process.env["GLOTTERFLY_SYNTHETIC_REFRESH_COUNTER_FILE"];
if (counterFile !== undefined && !isAbsolute(counterFile)) process.exit(2);

const refreshSimulation: SyntheticRefreshSimulation = async (signal) => {
  if (counterFile !== undefined) appendFileSync(counterFile, "refresh\n", "utf8");
  if (refreshMode === "hang") {
    // Never settles and ignores the abort signal, so the bounded
    // wait in the store is what ends the operation.
    return new Promise<"ok">(() => undefined);
  }
  if (refreshDelayMs > 0) {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, refreshDelayMs);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        },
        { once: true },
      );
    });
  }
  return refreshMode;
};

let store: SyntheticAccountStore;
try {
  store = new SyntheticAccountStore({
    directory,
    expectedClientId: clientId,
    lockTimeoutMs: boundedEnvInt("GLOTTERFLY_SYNTHETIC_LOCK_TIMEOUT_MS", 2_000, 0, 10_000),
    operationTimeoutMs: boundedEnvInt(
      "GLOTTERFLY_SYNTHETIC_OPERATION_TIMEOUT_MS",
      30_000,
      1,
      120_000,
    ),
  });
} catch {
  process.exit(2);
}

runNativeHostOverStdio(
  (emit, onFatal) =>
    new NativeHostSession(emit, {
      onFatal,
      syntheticAccount: {
        store,
        identity: { clientId, subject },
        refreshSimulation,
      },
    }),
);
