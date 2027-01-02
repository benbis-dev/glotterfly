import { BoundedFrameWriter, FrameDecoder } from "./framing.ts";
import { NativeHostSession, type SyntheticAccountConfig } from "./host.ts";

export function runNativeHostOverStdio(syntheticAccount?: SyntheticAccountConfig): void {
  // Origin shape is defence in depth; the manifest's allowed_origins controls admission.
  const callerOrigin = process.argv[2];
  if (callerOrigin !== undefined && !/^chrome-extension:\/\/[a-p]{32}\/$/.test(callerOrigin)) {
    process.exit(2);
  }

  const writer = new BoundedFrameWriter(process.stdout);
  const decoder = new FrameDecoder();
  const session = new NativeHostSession(
    (message) => {
      writer.write(message);
    },
    { ...(syntheticAccount ? { syntheticAccount } : {}), onFatal: fatal },
  );

  let shuttingDown = false;
  function shutdown(): void {
    if (shuttingDown) return;
    shuttingDown = true;
    // Allow normal flush and lock release, but a stalled pipe cannot keep us alive forever.
    // Pending logout may wait up to the synthetic store's 10s lock limit.
    setTimeout(() => process.exit(), session.drainingLogout ? 11_000 : 1_000).unref();
    if (!session.closed) session.dispose();
    process.stdin.destroy();
  }

  function fatal(): void {
    process.exitCode = 2;
    shutdown();
  }

  process.stdin.on("error", fatal);
  process.stdout.on("error", fatal);

  // Do not serialize behind long-running work: cancellation must interrupt it.
  process.stdin.on("data", (chunk: Buffer) => {
    try {
      for (const message of decoder.push(chunk)) {
        if (session.closed) break;
        session.handle(message).catch(fatal);
      }
    } catch {
      fatal();
    }
  });
  process.stdin.on("end", () => {
    try {
      decoder.end();
      shutdown();
    } catch {
      fatal();
    }
  });
}
