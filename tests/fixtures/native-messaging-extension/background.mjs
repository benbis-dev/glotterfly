/* global chrome */
// Disposable fixture only. It exercises connectNative against the
// prototype host with synthetic text. It is never packaged with the
// product extension, which does not request nativeMessaging.
const HOST_NAME = "dev.benbis.glotterfly.prototype";
let port = null;
let ready = false;
let queue = [];
let nextId = 0;
const waiters = new Map();

function connect() {
  ready = false;
  queue = [];
  port = chrome.runtime.connectNative(HOST_NAME);
  nextId += 1;
  const helloId = `fixture-hello-${nextId}`;
  port.onMessage.addListener((message) => {
    if (message.id === helloId) {
      // Every fresh port, including after a worker restart, handshakes
      // before any queued request is sent. Nothing is resent from a
      // previous port; queued requests belong to this port only.
      if (message.event === "result") {
        ready = true;
        const pending = queue;
        queue = [];
        for (const queued of pending) port.postMessage(queued);
      } else {
        port.disconnect();
      }
      return;
    }
    const waiter = waiters.get(message.id);
    if (waiter) waiter(message);
  });
  port.onDisconnect.addListener(() => {
    const error = chrome.runtime.lastError;
    for (const waiter of waiters.values()) {
      waiter({
        event: "error",
        terminal: "outcome_unknown",
        code: "port_disconnected",
        message: error ? error.message : "Native port disconnected.",
      });
    }
    waiters.clear();
    queue = [];
    ready = false;
    port = null;
  });
  port.postMessage({
    v: 1,
    id: helloId,
    op: "hello",
    client: "glotterfly-fixture",
    protocol: 1,
  });
}

function send(request, onMessage) {
  if (!port) connect();
  nextId += 1;
  const id = `fixture-${nextId}`;
  waiters.set(id, (message) => {
    onMessage(message);
    if (message.event === "result" || message.event === "error") {
      waiters.delete(id);
    }
  });
  const message = { v: 1, id, ...request };
  if (ready) {
    port.postMessage(message);
  } else {
    queue.push(message);
  }
  return id;
}

// Observed translate for the Windows witness: the fixture page
// opens this port and receives every host reply as it arrives, so
// the witness can synchronise on the actual first chunk before
// killing the host mid-request. Extension pages only; the fixture
// has no content scripts. Synthetic segments only, as below.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "fixture-observe") return;
  port.onMessage.addListener((message) => {
    if (message.kind !== "translate" || !Array.isArray(message.segments)) return;
    send(
      {
        op: "translate",
        targetLanguage: "fi",
        segments: message.segments,
      },
      (reply) => port.postMessage(reply),
    );
  });
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.kind === "hello") {
    send({ op: "hello", client: "glotterfly-fixture", protocol: 1 }, sendResponse);
    return true;
  }
  if (message.kind === "status") {
    send({ op: "status" }, sendResponse);
    return true;
  }
  if (message.kind === "translate") {
    const chunks = [];
    // The Windows witness passes its own synthetic segments; the host
    // validates them strictly. Manual popup use keeps the defaults.
    const segments = Array.isArray(message.segments)
      ? message.segments
      : [
          { id: "a", text: "Synthetic fixture text." },
          { id: "b", text: "Second synthetic segment." },
        ];
    send(
      {
        op: "translate",
        targetLanguage: "fi",
        segments,
      },
      (reply) => {
        if (reply.event === "chunk") chunks.push(...reply.segments);
        if (reply.event === "result" || reply.event === "error") {
          sendResponse({ reply, chunks });
        }
      },
    );
    return true;
  }
  return false;
});
