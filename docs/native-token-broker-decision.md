# Native token broker decision record

## Status

Prototype slice 1 only, approved by Tai on 30 December 2026 as "build
the prototype". Synthetic data only. This record adds no product
permission, no live sign-in, no credential, no provider call, no
persistence, no installer and no release. The product extension in
`apps/extension/` is unchanged and still does not request
`nativeMessaging`; `docs/permissions.md` therefore does not change in
this slice.

## Decision

Glotterfly will plan around option B from `docs/native-companion.md`,
a native token broker, Windows first, Chrome only. The native process
would own OAuth exchange, refresh and inference calls, and tokens
would never enter extension code. The extension sends bounded page
text segments and receives translated segments back.

This supersedes, for planning purposes, the earlier invariants that
put credentials in the privileged extension runtime
(`docs/architecture.md`, `docs/threat-model.md`), the keychain helper
fallback named in `docs/siwc-spike.md`, and the statement in
`docs/native-companion.md` that a token broker needs a separate
design before it can be considered. This document is that separate
design's first slice. Persistent login remains undecided; nothing here
approves storing credentials anywhere.

Provider policy is still not authoritatively confirmed. The OpenAI
support reply received in December 2026 recommended a token-free
extension plus a local runtime, but it came from an AI support agent
and is not policy confirmation. No live credential work starts until
that is resolved in writing or by an attended test Tai approves.

## Slice 1 scope

Included:

- `packages/native-host/`: candidate TypeScript and Node host, run
  directly by Node type stripping through a `.cmd` launcher. This
  proves the candidate runtime shape, not distribution. A signed,
  self-contained binary, signing, SmartScreen reputation, update
  delivery and rollback are later distribution costs, named here so
  the scope decision carries them.
- Strict framed protocol: Chrome native messaging framing (4-byte
  little-endian length plus UTF-8 JSON) with a 64 KiB frame bound in
  both directions, far under Chrome's caps. Closed operation set:
  `hello`, `status`, `translate`, `translate.cancel`, `auth.start`,
  `auth.cancel`, `logout`. The auth operations are reserved shapes
  that fail before start in this slice.
- Fake bounded translation only: at most 32 segments, 2,000
  characters each, 8,000 total, canonical BCP 47 target language,
  sequenced chunks, one terminal state per request exactly once:
  `completed`, `cancelled`, `failed_before_start` or
  `outcome_unknown`. Unknown is never reported as failed.
- `tests/fixtures/native-messaging-extension/`: disposable fixture
  extension, the only place `nativeMessaging` is requested. It is
  never packaged with the product extension.
- Per-user Windows registration script (HKCU, Chrome only) taking the
  exact extension ID, plus clean unregistration. It is run manually
  in a disposable setup only, never by CI or an installer.

Excluded: product permissions, OAuth, provider calls, tokens,
persistence, real page text, spending, installing anything on Tai's
PC, deployment and release.

## Invariants carried into later slices

- The host constructs and opens the authorization URL itself. The
  full URL never returns to extension IPC.
- No caller-supplied URL, endpoint, prompt, instructions or model.
  The host owns prompt construction and output validation; the
  extension owns page discovery, segmentation and rendering.
- Disconnect is the normal case. Chrome starts one host per
  `connectNative` port, and `connectNative` keeps the service worker
  alive since Chrome 105, so no keepalive workaround is planned.
  Stdin EOF cancels in-flight work. Reconnect is for `hello` and
  `status` only; translation and sign-in are never resent silently,
  because a silent resend can duplicate usage and page text
  disclosure. Retry needs explicit user action.
- User cancel, logout and port disconnect are distinct events with
  distinct cleanup. Cancel names the request ID and reports
  `cancelled`, `already_completed` or `unknown`.
- A generation counter invalidates in-flight work on logout and
  account switch. Cross-process single ownership (a Windows named
  mutex or equivalent) is required before any real credential exists,
  so two host processes cannot refresh, switch account or log out
  concurrently. It is deliberately not faked in this slice.
- `allowed_origins` names exact extension IDs with no wildcards. It
  is not protection against other software running as the same OS
  user, and the design must keep saying so. Extension ID stability
  (store, unpacked, other browsers) is a packaging dependency: the
  installer must be built with the exact store ID known, and the
  disposable proof records which ID it registered.
- Loopback callback admission, when auth is built, binds 127.0.0.1
  only on an OS-assigned port with a fixed path, validates method,
  Host header and size bounds, consumes the transaction only on exact
  path plus matching state, caps wrong-state attempts, and serves a
  success page that echoes no code or state.
- Fake provider behaviour exists only in this prototype. A release
  artifact must be checked for its absence before any distribution.

## Acceptance list for slice 1

Automated here: framing round-trip, oversize and truncated frames
refused, invalid JSON refused, hello required, version mismatch
refused, caller-supplied URL refused, unknown operation refused,
non-canonical language refused, a huge unexpected field answered
with small fixed error text, oversize batches and duplicate segment
IDs refused, sequenced fake translation with one terminal result,
cancel mid-flight with outcome reporting, second concurrent
translation refused, duplicate request IDs (including malformed
replays and duplicates during flight) fail the session closed with
no second terminal, replay protection is never evicted at the
128-request whole-session bound, queued output for a nonreading
peer is byte-bounded and fails closed, auth reserved and
unavailable, logout generation bump, dispose emits nothing further.

Witnessed on Linux Chromium with the disposable fixture and an
isolated profile and home: hello, status and fake translation over
a real `connectNative` port, cancel mid-flight, huge-field refusal,
duplicate-ID disconnect, host killed mid-request with no terminal
and no silent resend, reconnect for hello and status only, worker
stop with host exit and restart reconnect, wrong-extension refusal
by `allowed_origins`, wrong caller origin refused, and clean
removal of the registration. That is portable evidence only.

Manual, in a disposable Windows Chrome profile, before any claim
that the Windows path works end to end: record the fixture
extension ID, register per-user (HKCU) with that exact ID through
the `.cmd` launcher, hello and status succeed, fake translation
returns both segments, host killed mid-request surfaces
`outcome_unknown` in the fixture with no silent resend, worker
restart reconnects for status only, second host instance behaviour
observed, clean removal of registration verified. Signed
packaging, SmartScreen reputation and store extension ID stability
are also unexercised. This slice does not claim that run has
happened.

## Next gates

1. Independent review of this slice at exact head.
2. Manual disposable-profile Windows run above, witnessed.
3. Provider policy confirmation for loopback redirect, issued client
   binding, native token use, refresh persistence, multiple accounts
   and third-party distribution.
4. Separate approved slices for cross-process lock, credential
   storage, auth flow, product `nativeMessaging` permission with its
   `docs/permissions.md` update, and signed distribution.
