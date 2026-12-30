import { FrameDecoder, encodeFrame } from "./framing.ts";
import { NativeHostSession } from "./host.ts";
import { ProtocolError } from "./protocol.ts";

// Candidate TS/Node host entrypoint. Stdout carries framed protocol
// messages only; nothing is logged anywhere. Chrome passes the caller
// origin as the first argument on Windows; validate its shape as
// defence in depth. allowed_origins in the host manifest is the real
// admission control and is not protection against other software
// running as the same OS user.
const callerOrigin = process.argv[2];
if (callerOrigin !== undefined && !/^chrome-extension:\/\/[a-p]{32}\/$/.test(callerOrigin)) {
  process.exit(2);
}

const decoder = new FrameDecoder();
const session = new NativeHostSession((message) => {
  process.stdout.write(encodeFrame(message));
});

// Requests are handled in arrival order, except that a cancel must be
// able to interrupt an in-flight translation, so handling is not
// serialised behind a long-running translate.
process.stdin.on("data", (chunk: Buffer) => {
  let messages: unknown[];
  try {
    messages = decoder.push(chunk);
  } catch (error) {
    if (error instanceof ProtocolError) {
      session.dispose();
      process.exit(2);
    }
    throw error;
  }
  for (const message of messages) {
    void session.handle(message);
  }
});

process.stdin.on("end", () => {
  try {
    decoder.end();
  } catch {
    session.dispose();
    process.exit(2);
  }
  session.dispose();
  process.exit(0);
});
