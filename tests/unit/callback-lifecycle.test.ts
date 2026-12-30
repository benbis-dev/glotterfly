import { describe, expect, it, vi } from "vitest";
import { CallbackLifecycle } from "../../packages/auth-siwc/src/callback-lifecycle";
import { callbackRegex, type DnrApi } from "../../packages/auth-siwc/src/dnr";
import type { AuthorizationTransaction } from "../../packages/auth-siwc/src/transaction";

const STATE = "state-state-state-state-state";
const CALLBACK = `chrome-extension://example/oauth-callback.html?code=abc&state=${STATE}&client_id=issued-123`;

function transaction(): AuthorizationTransaction {
  return {
    clientId: "dynamic_agent_client",
    hostId: "urn:uuid:00000000-0000-4000-8000-000000000000",
    redirectUri: "http://127.0.0.1:53147/auth/callback",
    state: STATE,
    nonce: "nonce-nonce-nonce-nonce-nonce",
    verifier: "v".repeat(64),
    challenge: "c".repeat(43),
    createdAt: 1,
  };
}

type UpdateSessionRulesMock = ReturnType<typeof vi.fn<DnrApi["updateSessionRules"]>>;

interface FakeDnr {
  isRegexSupported: DnrApi["isRegexSupported"];
  updateSessionRules: UpdateSessionRulesMock;
}

function fakeDnr(overrides: Partial<DnrApi> = {}): FakeDnr {
  return {
    isRegexSupported: vi.fn(() => Promise.resolve({ isSupported: true })),
    updateSessionRules: vi.fn<DnrApi["updateSessionRules"]>(() => Promise.resolve()),
    ...overrides,
  } as FakeDnr;
}

function fakeTimers() {
  let pending: (() => void) | null = null;
  return {
    timers: {
      setTimeout: (callback: () => void) => {
        pending = callback;
        return 1;
      },
      clearTimeout: () => {
        pending = null;
      },
    },
    fire: () => pending?.(),
    get pending() {
      return pending !== null;
    },
  };
}

async function begun(dnr = fakeDnr(), extra: object = {}) {
  const clock = fakeTimers();
  const lifecycle = new CallbackLifecycle({
    dnr,
    timers: clock.timers,
    now: () => 1_000,
    ...extra,
  });
  await lifecycle.begin(transaction(), {
    extensionCallbackUrl: "chrome-extension://example/oauth-callback.html",
    timeoutMs: 60_000,
  });
  return { lifecycle, dnr, clock };
}

describe("callback lifecycle", () => {
  it("installs the exact loopback rule before becoming active", async () => {
    const { lifecycle, dnr } = await begun();
    expect(lifecycle.active).toBe(true);
    const rule = dnr.updateSessionRules.mock.calls[0]?.[0].addRules?.[0];
    expect(rule?.condition.regexFilter).toContain("53147");
    expect(rule?.action.redirect.regexSubstitution).toBe(
      "chrome-extension://example/oauth-callback.html\\1",
    );
  });

  it("aborts before activation when regex support is refused", async () => {
    const dnr = fakeDnr({
      isRegexSupported: vi.fn(() => Promise.resolve({ isSupported: false, reason: "synthetic" })),
    });
    const lifecycle = new CallbackLifecycle({ dnr, timers: fakeTimers().timers });
    await expect(
      lifecycle.begin(transaction(), {
        extensionCallbackUrl: "chrome-extension://example/oauth-callback.html",
        timeoutMs: 60_000,
      }),
    ).rejects.toThrow("OAuth callback regex unsupported: synthetic");
    expect(lifecycle.active).toBe(false);
    expect(dnr.updateSessionRules).not.toHaveBeenCalled();
  });

  it("aborts before activation when installing the rule rejects", async () => {
    const dnr = fakeDnr({
      updateSessionRules: vi.fn<DnrApi["updateSessionRules"]>(() =>
        Promise.reject(new Error("synthetic install failure")),
      ),
    });
    const lifecycle = new CallbackLifecycle({ dnr, timers: fakeTimers().timers });
    await expect(
      lifecycle.begin(transaction(), {
        extensionCallbackUrl: "chrome-extension://example/oauth-callback.html",
        timeoutMs: 60_000,
      }),
    ).rejects.toThrow("synthetic install failure");
    expect(lifecycle.active).toBe(false);
  });

  it("rejects a second concurrent attempt without touching the rule", async () => {
    const { lifecycle, dnr } = await begun();
    await expect(
      lifecycle.begin(transaction(), {
        extensionCallbackUrl: "chrome-extension://example/oauth-callback.html",
        timeoutMs: 60_000,
      }),
    ).rejects.toThrow("already active");
    expect(dnr.updateSessionRules).toHaveBeenCalledTimes(1);
  });

  it("consumes a callback exactly once and removes the rule", async () => {
    const { lifecycle, dnr, clock } = await begun();
    await expect(lifecycle.consume(CALLBACK)).resolves.toEqual({
      code: "abc",
      issuedClientId: "issued-123",
    });
    expect(lifecycle.active).toBe(false);
    expect(clock.pending).toBe(false);
    expect(dnr.updateSessionRules).toHaveBeenLastCalledWith({ removeRuleIds: [7001] });
    await expect(lifecycle.consume(CALLBACK)).rejects.toThrow("No authorization callback");
  });

  it("does not consume the attempt on a state mismatch", async () => {
    const { lifecycle, dnr } = await begun();
    await expect(
      lifecycle.consume(
        "chrome-extension://example/oauth-callback.html?code=abc&state=wrong&client_id=issued-123",
      ),
    ).rejects.toThrow("OAuth state mismatch");
    expect(lifecycle.active).toBe(true);
    expect(dnr.updateSessionRules).toHaveBeenCalledTimes(1);
    await expect(lifecycle.consume(CALLBACK)).resolves.toMatchObject({ code: "abc" });
  });

  it("removes the rule on matching-state user cancellation", async () => {
    const { lifecycle, dnr } = await begun();
    await expect(
      lifecycle.consume(
        `chrome-extension://example/oauth-callback.html?error=access_denied&state=${STATE}`,
      ),
    ).rejects.toThrow("access_denied");
    expect(lifecycle.active).toBe(false);
    expect(dnr.updateSessionRules).toHaveBeenLastCalledWith({ removeRuleIds: [7001] });
  });

  it("surfaces remove failure instead of swallowing it", async () => {
    const dnr = fakeDnr();
    const { lifecycle } = await begun(dnr);
    dnr.updateSessionRules.mockRejectedValueOnce(new Error("synthetic remove failure"));
    await expect(lifecycle.consume(CALLBACK)).rejects.toThrow("synthetic remove failure");
    expect(lifecycle.active).toBe(false);
    // A replacement attempt is refused while the orphan rule may
    // still exist, and refusing it does not touch the rule.
    await expect(
      lifecycle.begin(transaction(), {
        extensionCallbackUrl: "chrome-extension://example/oauth-callback.html",
        timeoutMs: 60_000,
      }),
    ).rejects.toThrow("cleanup is unverified");
    expect(dnr.updateSessionRules).toHaveBeenCalledTimes(2);
    // Reconciliation retries the cleanup; once verified, a new
    // attempt may start.
    await expect(lifecycle.reconcile(null)).resolves.toBe(false);
    expect(dnr.updateSessionRules).toHaveBeenLastCalledWith({ removeRuleIds: [7001] });
    await lifecycle.begin(transaction(), {
      extensionCallbackUrl: "chrome-extension://example/oauth-callback.html",
      timeoutMs: 60_000,
    });
    expect(lifecycle.active).toBe(true);
  });

  it("removes the rule and notifies on timeout", async () => {
    const onTimeout = vi.fn();
    const { lifecycle, dnr, clock } = await begun(fakeDnr(), { onTimeout });
    clock.fire();
    await vi.waitFor(() => {
      expect(onTimeout).toHaveBeenCalledTimes(1);
    });
    expect(lifecycle.active).toBe(false);
    expect(dnr.updateSessionRules).toHaveBeenLastCalledWith({ removeRuleIds: [7001] });
    await expect(lifecycle.consume(CALLBACK)).rejects.toThrow("No authorization callback");
  });

  it("reports timeout cleanup failure through onCleanupError", async () => {
    const onCleanupError = vi.fn();
    const dnr = fakeDnr();
    const { clock } = await begun(dnr, { onCleanupError });
    dnr.updateSessionRules.mockRejectedValueOnce(new Error("synthetic remove failure"));
    clock.fire();
    await vi.waitFor(() => {
      expect(onCleanupError).toHaveBeenCalledTimes(1);
    });
  });

  it("fails closed on an expired callback even if the timer never fired", async () => {
    let now = 1_000;
    const dnr = fakeDnr();
    const lifecycle = new CallbackLifecycle({
      dnr,
      timers: fakeTimers().timers,
      now: () => now,
    });
    await lifecycle.begin(transaction(), {
      extensionCallbackUrl: "chrome-extension://example/oauth-callback.html",
      timeoutMs: 60_000,
    });
    now = 61_000;
    await expect(lifecycle.consume(CALLBACK)).rejects.toThrow("timed out");
    expect(dnr.updateSessionRules).toHaveBeenLastCalledWith({ removeRuleIds: [7001] });
  });

  it("cancel removes the rule and clears the timer", async () => {
    const { lifecycle, dnr, clock } = await begun();
    await lifecycle.cancel();
    expect(lifecycle.active).toBe(false);
    expect(clock.pending).toBe(false);
    expect(dnr.updateSessionRules).toHaveBeenLastCalledWith({ removeRuleIds: [7001] });
  });

  it("restart reconciliation removes a leftover rule and refuses the callback", async () => {
    // A fresh owner after worker restart holds no transaction, while
    // the DNR session rule may still exist. It must be removed.
    const dnr = fakeDnr();
    const restarted = new CallbackLifecycle({ dnr, timers: fakeTimers().timers });
    await expect(restarted.reconcile(null)).resolves.toBe(false);
    expect(dnr.updateSessionRules).toHaveBeenCalledWith({ removeRuleIds: [7001] });
    await expect(restarted.consume(CALLBACK)).rejects.toThrow("No authorization callback");
  });

  it("reconciliation keeps only the matching live transaction", async () => {
    const { lifecycle, dnr } = await begun();
    await expect(lifecycle.reconcile(STATE)).resolves.toBe(true);
    expect(dnr.updateSessionRules).toHaveBeenCalledTimes(1);
    await expect(lifecycle.reconcile("some-other-state")).resolves.toBe(false);
    expect(lifecycle.active).toBe(false);
    expect(dnr.updateSessionRules).toHaveBeenLastCalledWith({ removeRuleIds: [7001] });
  });

  it("preserves percent-encoded query values verbatim through the regex", async () => {
    const query = `?code=a%2Fb%3Dc%26d&state=${STATE}&client_id=issued-123&scope=openid%20profile`;
    const match = new RegExp(callbackRegex(53147)).exec(
      `http://127.0.0.1:53147/auth/callback${query}`,
    );
    expect(match?.[1]).toBe(query);

    const { lifecycle } = await begun();
    await expect(
      lifecycle.consume(`chrome-extension://example/oauth-callback.html${query}`),
    ).resolves.toEqual({ code: "a/b=c&d", issuedClientId: "issued-123" });
  });

  it("rejects a non-loopback transaction redirect", async () => {
    const lifecycle = new CallbackLifecycle({ dnr: fakeDnr(), timers: fakeTimers().timers });
    await expect(
      lifecycle.begin(
        { ...transaction(), redirectUri: "https://example.com/auth/callback" },
        {
          extensionCallbackUrl: "chrome-extension://example/oauth-callback.html",
          timeoutMs: 60_000,
        },
      ),
    ).rejects.toThrow("not the loopback callback");
  });

  it("cancel during install removes the rule once install finishes", async () => {
    let resolveInstall: () => void = () => undefined;
    const dnr = fakeDnr({
      updateSessionRules: vi.fn<DnrApi["updateSessionRules"]>(
        () =>
          new Promise<void>((resolve) => {
            resolveInstall = resolve;
          }),
      ),
    });
    const lifecycle = new CallbackLifecycle({ dnr, timers: fakeTimers().timers });
    const beginning = lifecycle.begin(transaction(), {
      extensionCallbackUrl: "chrome-extension://example/oauth-callback.html",
      timeoutMs: 60_000,
    });
    await vi.waitFor(() => {
      expect(dnr.updateSessionRules).toHaveBeenCalledTimes(1);
    });
    const cancelling = lifecycle.cancel();
    dnr.updateSessionRules.mockResolvedValue(undefined);
    resolveInstall();
    await beginning;
    await cancelling;
    expect(lifecycle.active).toBe(false);
    expect(dnr.updateSessionRules).toHaveBeenLastCalledWith({ removeRuleIds: [7001] });
  });

  it("refuses a replacement attempt while removal is still in flight", async () => {
    const dnr = fakeDnr();
    const { lifecycle } = await begun(dnr);
    let resolveRemoval: () => void = () => undefined;
    dnr.updateSessionRules.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveRemoval = resolve;
        }),
    );
    const consuming = lifecycle.consume(CALLBACK);
    await expect(
      lifecycle.begin(transaction(), {
        extensionCallbackUrl: "chrome-extension://example/oauth-callback.html",
        timeoutMs: 60_000,
      }),
    ).rejects.toThrow("already active");
    resolveRemoval();
    await expect(consuming).resolves.toMatchObject({ code: "abc" });
    await lifecycle.begin(transaction(), {
      extensionCallbackUrl: "chrome-extension://example/oauth-callback.html",
      timeoutMs: 60_000,
    });
    expect(lifecycle.active).toBe(true);
  });

  it("rejects a wrong-origin callback without consuming the attempt", async () => {
    const { lifecycle, dnr } = await begun();
    await expect(
      lifecycle.consume(
        `chrome-extension://other/oauth-callback.html?code=fake&state=${STATE}&client_id=synthetic-client`,
      ),
    ).rejects.toThrow("expected extension page");
    expect(lifecycle.active).toBe(true);
    expect(dnr.updateSessionRules).toHaveBeenCalledTimes(1);
    await expect(lifecycle.consume(CALLBACK)).resolves.toMatchObject({ code: "abc" });
  });

  it("rejects wrong or ambiguous state without side effects, even when malformed", async () => {
    const { lifecycle, dnr } = await begun();
    await expect(
      lifecycle.consume(
        "chrome-extension://example/oauth-callback.html?code=abc&state=wrong&unexpected=1",
      ),
    ).rejects.toThrow("OAuth state mismatch");
    await expect(
      lifecycle.consume(
        `chrome-extension://example/oauth-callback.html?code=abc&state=${STATE}&state=wrong`,
      ),
    ).rejects.toThrow("OAuth state mismatch");
    expect(lifecycle.active).toBe(true);
    expect(dnr.updateSessionRules).toHaveBeenCalledTimes(1);
    await expect(lifecycle.consume(CALLBACK)).resolves.toMatchObject({ code: "abc" });
  });
});
