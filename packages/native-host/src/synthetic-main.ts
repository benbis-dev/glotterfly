import { appendFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runNativeHostOverStdio } from "./stdio-entry.ts";
import { SyntheticAccountStore } from "./synthetic-account-store.ts";

// Unregistered test process only. Neither IPC nor email supplies identity.
function required(name: string): string {
  const value = process.env[name];
  if (!value) process.exit(2);
  return value;
}

function milliseconds(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  if (!/^\d{1,7}$/.test(raw)) process.exit(2);
  const value = Number(raw);
  if (value < min || value > max) process.exit(2);
  return value;
}

const directory = required("GLOTTERFLY_SYNTHETIC_ACCOUNT_DIR");
const clientId = required("GLOTTERFLY_SYNTHETIC_CLIENT_ID");
const subject = required("GLOTTERFLY_SYNTHETIC_SUBJECT");
const counter = process.env["GLOTTERFLY_SYNTHETIC_REFRESH_COUNTER_FILE"];
if (!isAbsolute(directory) || (counter !== undefined && !isAbsolute(counter))) process.exit(2);
const mode = process.env["GLOTTERFLY_SYNTHETIC_REFRESH_MODE"] ?? "ok";
if (mode !== "ok" && mode !== "revoked" && mode !== "unknown" && mode !== "hang") process.exit(2);
const delayMs = milliseconds("GLOTTERFLY_SYNTHETIC_REFRESH_DELAY_MS", 0, 0, 60_000);

let store: SyntheticAccountStore;
try {
  store = new SyntheticAccountStore({
    directory,
    expectedClientId: clientId,
    lockTimeoutMs: milliseconds("GLOTTERFLY_SYNTHETIC_LOCK_TIMEOUT_MS", 2_000, 0, 10_000),
    operationTimeoutMs: milliseconds(
      "GLOTTERFLY_SYNTHETIC_OPERATION_TIMEOUT_MS",
      30_000,
      1,
      120_000,
    ),
  });
} catch {
  process.exit(2);
}

runNativeHostOverStdio({
  store,
  identity: { clientId, subject },
  refreshSimulation: async (signal) => {
    if (counter !== undefined) appendFileSync(counter, "refresh\n");
    if (mode === "hang") return new Promise<never>(() => undefined);
    if (delayMs > 0) await delay(delayMs, undefined, { signal });
    return mode;
  },
});
