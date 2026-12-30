# Native token broker decision record

## Status

Prototype slices 1 and 2, approved by Tai on 30 December 2026 as
"build the prototype" and "continue synthetic OAuth". Synthetic data
only. This record adds no product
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

## Slice 2 scope

Slice 2 adds a synthetic loopback OAuth flow behind a test-only seam
in `packages/native-host/src/oauth.ts`. The shipped entrypoint passes
no auth configuration, so `auth.start` and `auth.cancel` stay
unavailable there and the product extension is unchanged. The fake
provider, synthetic keys and identity validator exist only in
`tests/unit/native-oauth.test.ts`; no real provider endpoint, login,
credential, account, persistence or inference is involved, and the
flow refuses any authorization endpoint that is not plain http on
127.0.0.1, so the seam cannot be pointed at a real provider.

Included:

- Fresh transaction per attempt: state, nonce and PKCE verifier and
  challenge are generated in the host for every `auth.start`, never
  reused across replacement, failure or success.
- The host binds 127.0.0.1 on an OS-assigned port before constructing
  the exact redirect URI `http://127.0.0.1:<port>/auth/callback`, then
  opens only the synthetic authorize URL itself. No auth URL, state,
  code, verifier or token crosses extension IPC in either direction;
  IPC carries only a bounded signed-in flag and fixed outcome codes.
- Callback admission is distinct from the extension DNR callback path
  and leaves its strict admission untouched. Method, Host header,
  fixed path, target size and body absence are validated. The raw
  request target must be the exact origin-form callback path before
  any URL parsing, so dot-segment, alternate and absolute-form
  targets that a normalizing parser would rewrite are rejected
  without consuming the attempt. Only
  exactly one matching state can consume the attempt: wrong, missing
  or duplicate state, and every other non-matching request, is a
  bounded bad attempt that does not consume it. A matching state with
  a malformed shape, wrong client ID, provider error or denial fails
  closed and consumes it. Bad attempts and total wait are bounded.
- The callback page is a fixed generic message with no-store,
  no-referrer and a `default-src 'none'` policy, echoing no code,
  state or provider text. It is served before exchange, identity
  and scope gates run, so it stays neutral (callback received,
  return to the app for the result) and never claims success early.
  The listener closes on completion, denial,
  malformed callback, attempt cap, timeout, `auth.cancel`, logout,
  replacement, port disconnect and host death, before any exchange.
- Exactly one exchange per code, bound to the exact redirect URI,
  client ID and PKCE verifier. A definitive rejection is `failed`; a
  transport failure or exchange timeout is `outcome_unknown`; neither
  is retried. Cancel and the exchange deadline bound the exchange
  await itself, and identity validation separately, so a
  noncooperative dependency that ignores its abort signal and never
  settles still ends the attempt exactly once with any late value
  discarded. The token response shape is strictly validated, the
  granted scope must include the direct scope, and identity is gated
  cryptographically through an injected validator (jose against a
  synthetic local JWKS in tests) checking signature, issuer, exact
  audience, expiry and nonce. Tokens and subject are discarded; the
  only retained state is an in-memory signed-in flag.
- A second `auth.start` replaces a pending attempt and kills its
  state. Cancel or replacement landing while the listener binds
  never opens the browser, and the host rechecks attempt ownership
  and the abort controller at the final state-commit boundary, so a
  stale attempt cannot set the signed-in flag or claim completion.
  Translation interleaves with a pending attempt. A new
  terminal state `failed` covers definitive failure after work
  started, distinct from `failed_before_start` and `outcome_unknown`.

Automated in `tests/unit/native-oauth.test.ts` against a real
127.0.0.1 listener and fake provider over real HTTP: end-to-end
success with IPC secrecy checks, non-consuming bad requests, attempt
cap, denial, seven matching-state malformed shapes, cancel, logout,
dispose, timeout, replacement, port conflict, non-loopback endpoint
refusal, browser-open failure, an opener that returns only after the
callback arrived, definitive and unknown exchange
outcomes, cancel during a hung exchange, noncooperative exchange
and validator deadline and cancel bounds, alternate raw callback
paths, a neutral callback page on later gate failures, cancel and
replacement at the state-commit boundary, immediate cancel and
replacement before browser open, five identity failures including
multi-audience,
missing direct scope, fresh transactions, provider-side exact
redirect, client and PKCE binding with single presentation, and the
no-seam session staying unavailable.

Still excluded: real provider endpoints or login, real credentials or
accounts, persistent storage or sessions, inference, product manifest
permissions, registration or installation on a user machine,
deployment, spending and release. Cross-process single ownership,
credential storage and provider policy confirmation remain open gates
before any real credential exists.

## Slice 3 scope: synthetic product integration

Slice 3 wires the actual user-initiated pipeline to the fake
companion, in an explicitly opted-in synthetic variant only.
Building with `GLOTTERFLY_SYNTHETIC_NATIVE=1` produces an extension
named "Glotterfly Synthetic" whose manifest additionally requests
`nativeMessaging`. The default build is unchanged: same name, same
permissions, no native client constructed, and synthetic requests
answered as unavailable.

Included:

- Popup action in the synthetic variant only: the user picks a
  target language and clicks translate on the active tab. Nothing
  runs on page load or without that click.
- The privileged background injects the page script into that tab
  under `activeTab`, collects bounded readable segments (at most 32,
  2,000 characters each, 8,000 total), re-validates them at the
  privileged boundary, and sends only those segments plus a
  canonical language tag to the fixed fake host
  `dev.benbis.glotterfly.prototype`. No caller can supply a host,
  URL, endpoint, model or credential.
- Hello must complete with the `fake-translate` capability before
  any page text is sent. The native port has an explicit
  awaiting-hello then awaiting-result phase and a closed message
  schema: a duplicate hello, a chunk or completion for the
  translate id before hello, or an unknown extra field fails the
  request closed and exactly one translate is ever sent. Host
  output is validated field by field: exact request id, chunk
  sequence, segment ids drawn only from the request, no
  duplicates, bounded text, complete set before the terminal
  result is accepted. Disconnect or timeout is `outcome_unknown`,
  renders nothing, and is never resent; retry is a new user click
  on a new port. One synthetic translation runs at a time.
- Collection and rendering are bound to a per-operation id and the
  exact original text of every collected node in the injected top
  frame. Collect, render and invalidate messages are pinned to the
  exact `documentId` the injection landed in (missing document id
  fails closed, no new permission), so a navigation between
  injection and collect cannot deliver the operation to a
  replacement document. Render prevalidates the whole returned set
  against the current nodes before the first DOM write, so a
  mutated, removed, stale or partial batch writes nothing. Each
  operation id is one-shot for the document's lifetime: consumed
  ids are remembered under an explicit bound (128 per document)
  and new operations fail closed at the bound rather than evicting
  and reopening an old id. The page listener is registered only in
  the synthetic build; the default build keeps only the inspect
  action and cannot collect or render synthetic messages.
- The popup button stops the in-flight operation: the background
  aborts only that operation, disconnects its native port through
  the AbortSignal, invalidates the collected batch in the page so
  a late render is rejected, and releases the busy state.
- Validated results render back into the same tab with
  `textContent`, bilingual, after restoring any previous synthetic
  rendering. Page code never sees a credential, host name or URL.

Excluded: OAuth, tokens, provider calls, persistence, installer,
registration on a user machine, spending, deployment and release.
The synthetic variant must never be shipped as the product
extension; a release artifact check for the fake capability and the
synthetic name remains required before any distribution.

## Slice 4 scope: synthetic account store and cross-process locking

Slice 4 adds a source-only synthetic prototype of the native account
store and cross-process session locking in
`packages/native-host/src/synthetic-account-store.ts`, behind the
clearly named synthetic entrypoint
`packages/native-host/src/synthetic-main.ts`. The shipped entrypoint
`main.ts` passes no store, reads no synthetic configuration and is
unchanged in behaviour: sign-in and refresh stay unavailable there,
the launcher and host manifest still name `main.ts` only, and the
product extension still does not request `nativeMessaging`. No real
sign-in, token, provider, account, installer, persistent production
configuration, spending, publication or release is involved.

Included:

- Stable opaque synthetic host identity, created once under the lock
  on first sign-in and preserved across sign-out and host restart.
  Deleting the disposable store directory is the only reset, and it
  creates a new identity rather than reopening the old one.
- Exact issued-client binding plus validated subject as the account
  key. Email and display identity are never account keys, never
  stored and never cross IPC; the synthetic entrypoint deliberately does
  not read a fixture email value so tests can witness
  two accounts with the same email staying separate. A different
  client, even with the same subject, fails closed and leaves every
  record byte-identical. When the slice 2 OAuth flow is configured,
  the subject it validated cryptographically is bound host-side;
  subject, client and host identity never cross IPC.
- Separate bounded account records with one active session.
  Switching accounts signs the previous one out locally with a
  generation bump. Session authority is generation-bound and held
  only in host memory; every sign-in, refresh commit, sign-out and
  revocation increments the generation, so stale authority can never
  refresh or commit again, including after restart or in another
  host process. Sign-in commits are also bound to the store revision
  observed when the attempt started, so a logout landing in between
  makes the commit stale instead of resurrecting a session.
- Explicitly synthetic disposable backing-store seam: a plaintext
  JSON fixture in a host-side configured directory, containing only
  the synthetic host identity, client binding, synthetic subjects,
  generation counters and operation state. It must never hold a real
  token or real-token-like value, and it provides no operating
  system protection. There is no plaintext product fallback and no
  default-mode change. The secure backend remains unknown and
  unqualified.
- Bounded process-shared lock with atomic durable update. The lock is
  an exclusive-create lock file with a bounded, cancellable wait; it
  is never stolen, aged out or broken by timeout, PID or heartbeat
  guesses. Updates write a fresh temporary file in the same
  directory, fsync it, rename over the store file and fsync the
  directory where the platform allows. Refresh records a durable
  pending-operation intent before the simulated provider step and
  holds the lock across it, so the step runs at most once per
  generation. Sign-out records intent before the local clear commits
  and reports only what happened: cleared, already signed out,
  cleared uncertain state, or outcome unknown when the clear cannot
  be confirmed. Local clear makes no provider revocation claim;
  simulated revocation during refresh clears locally and completes
  truthfully. Unknown, cancelled and timed-out refresh outcomes
  settle the account uncertain and require a fresh sign-in; revoked
  or stale authority is never reopened, only replaced by a fresh
  sign-in at a new generation.
- Fail-closed state handling. Malformed, partial, oversize,
  symlinked, duplicate-account, dangling-active or
  client-mismatched state reads as unavailable, never as signed in,
  and is never overwritten or repaired by guessing. Partial
  temporary files are ignored by readers and cleaned by the next
  writer under the lock.

Platform limitation, explicit and narrow: Node's standard library
has no portable file lock or named mutex, and directory fsync is not
available on Windows through Node. If a host process is killed while
holding the lock, the lock file remains, later writers fail closed
as contended inside their bound, status reports the pending
operation as uncertain requiring a fresh sign-in, and no second
refresh of that generation can start. Recovery in this prototype is
deleting the disposable directory. That is a safety result, not a
liveness or production claim. A Windows user-protected store
(Credential Manager or DPAPI-backed storage), a Windows named mutex
or equivalent operating system lock with abandoned-owner handling,
signed installation and registration, and Windows durability
qualification are separate follow-up slices. No claim of operating
system protection is made from this fixture, and the prototype was
witnessed on Linux only.

Automated in `tests/unit/synthetic-account-store.test.ts`, including
two independent actual host processes sharing one disposable store
through the real framing and session code: normal success and
restart recovery, concurrent single-writer refresh with a refresh
counter proving one simulated step, kill and restart of the lock
owner mid-refresh with no double refresh or old-generation
resurrection, fail-closed contention, partial, malformed and
symlinked state, account A and B isolation including same email
with different subject and different client with same subject,
logout and account switch against an overlapping refresh, stale
authority and stale sign-in commit rejection, bounded cancellation
while waiting on the lock, bounded hung-refresh timeout, revocation
local clear, crash fault injection after temporary-file fsync and
before the atomic rename at the real storage boundary, the subject
validated by the synthetic OAuth flow binding host-side, and the
default entrypoint staying unchanged while ignoring synthetic
configuration.

Still excluded: real provider endpoints or login, real credentials
or accounts, production credential storage, operating system
keychain or user-protected store use, installer or registration on a
user machine, product manifest or IPC permission changes, a new CI
or Windows job, inference gating on account state, deployment,
spending and release. Fake translation is not gated on the synthetic
account state in this slice.

## Next gates

1. Independent review of this slice at exact head.
2. Manual disposable-profile Windows run above, witnessed.
3. Provider policy confirmation for loopback redirect, issued client
   binding, native token use, refresh persistence, multiple accounts
   and third-party distribution.
4. Separate approved slices for a production operating system lock
   (the slice 4 lock is a synthetic fail-closed prototype only),
   credential storage in a qualified user-protected store, real
   auth flow, product `nativeMessaging` permission with its
   `docs/permissions.md` update, and signed distribution.
