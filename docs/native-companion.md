# Native companion feasibility design

## Status

Update, 30 December 2026: Tai approved building the option B token
broker prototype. The decision record, slice 1 scope and acceptance
list live in `docs/native-token-broker-decision.md`, which supersedes
the planning invariants below where they conflict. The rest of this
document is kept as the original feasibility design.

Design only at the time of writing. This document adds no native host, no extension permission, no
installer, and no credential handling. It records the fallback named in
`docs/siwc-spike.md` so the decision can be reviewed before any code exists.

Implementation is not appropriate yet. The SIWC feasibility spike is still the
hard gate, and the right native shape depends on which part of browser
credential handling, if any, OpenAI rejects. Building a host now would guess
at that answer and could lock in the wrong trust boundary.

## Trigger conditions

Build nothing while browser session-only credential handling remains an open
question. Revisit this design only when one of these is true:

1. OpenAI confirms session-only browser storage is acceptable. Then do not
   build a native companion at all. A separate install is user friction and
   supply chain surface with no security gain.
2. OpenAI rejects persistent browser storage but accepts credentials in
   privileged extension memory during use. Then the minimal keychain helper
   below is the candidate, because it only changes where credentials rest
   between browser sessions.
3. OpenAI rejects credentials entering extension code at all. Then a keychain
   helper does not solve the problem, since it hands tokens back to the
   extension. That outcome needs a separate token broker design and a fresh
   review, not an extension of this one.

Persistent login across browser restarts is also a product decision. It is a
non-goal in `docs/threat-model.md` today, so a native companion needs that
decision changed explicitly before it is justified on convenience alone.

## Options considered

### A. Minimal keychain helper (recommended fallback)

A small native messaging host stores one SIWC credential bundle in the
operating system keychain and returns it only to the privileged extension
runtime. This single-bundle sketch covers one-account feasibility only.
It does not design production account handling, such as multiple accounts
or account switching; that needs its own design and review before any
production use. The extension still performs token refresh and OpenAI
requests with fixed endpoints, exactly as in `docs/architecture.md`.

- Solves: refresh credentials resting in browser storage between sessions.
- Does not solve: tokens existing in privileged extension memory while in
  use, or a compromised privileged runtime.
- Page text never goes to the helper. The helper has no network access and
  no fetch operation of any kind.

### B. Native token broker

The native process owns OAuth exchange, refresh, and OpenAI inference calls,
and the extension sends page text to it and receives translated text back.
Tokens never enter extension code.

- Solves: token exposure to extension code.
- Costs: the native process becomes a network client and a page text
  processor, streaming and cancellation must cross the native messaging
  boundary, and the install, signing, and update burden grows a lot.
- Only consider this under trigger condition 3, with its own design review.

### C. Rejected alternatives

- A localhost HTTP daemon. It adds a listening socket, port discovery, and
  local network attack surface that native messaging avoids.
- A plaintext or obfuscated credential file. That is weaker than the browser
  storage this fallback exists to replace.
- `storage.local`, IndexedDB, or sync storage for tokens. Already ruled out
  in `docs/architecture.md`; a native helper must not become a reason to
  quietly reintroduce them as a cache.

## Minimal helper shape

Chrome native messaging is the transport candidate: the extension declares
the `nativeMessaging` permission, Chrome starts the host as a separate
process, and the two exchange JSON over standard input and output. The host
is registered by a host manifest whose `allowed_origins` list names the exact
extension IDs allowed to connect, with no wildcards. The browser does not
install or manage the host. Reference:
https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging

Consequences that shape the design:

- Adding `nativeMessaging` is a new permission. It needs the security review
  and `docs/permissions.md` update required by `docs/development-rules.md`,
  in the same change that first requests it, not in this design.
- Extension ID stability matters. Store, unpacked development, and any future
  browser variants have different IDs, and each one allowed in the host
  manifest is a deliberate trust decision.
- The user installs the helper separately. Missing, outdated, or mismatched
  helper states are normal product states with clear UI, never a silent
  fallback to weaker storage.
- Firefox uses a different host registration model. Supporting it is a
  separate feasibility check, not an assumption.

## Protocol sketch

Versioned, strict schemas at both ends, validated at runtime like every other
trust boundary in this repository. The operation set is closed:

- `hello`: protocol and helper version handshake. Version mismatch disables
  credential features with a specific error, it does not degrade silently.
- `status`: whether a credential bundle exists, plus non-secret metadata
  only, such as expiry. Never token material.
- `store`: save one credential bundle (one-account feasibility only,
  not production account handling), bound to the issued SIWC client
  identifier and the opaque installation identifier, with a generation
  number so a stale write cannot overwrite a newer login or resurrect a
  logout.
- `load`: return the bundle to the privileged extension runtime only.
- `delete`: remove the bundle. Logout must call this and must report failure
  honestly if deletion fails.

Invariants:

- No arbitrary key and value storage, no arbitrary URL, no fetch, no page
  text, no model output. The helper cannot become a proxy or a general
  secret store for other features.
- Bounded message sizes, bounded timeouts, and one in-flight credential
  operation at a time. Refresh stays single-flight in the extension.
- Replacement is atomic from the extension point of view: a crash mid-store
  leaves either the old bundle or the new bundle, never a torn mix.
- The helper logs nothing secret and, by default, nothing at all. Errors are
  small stable codes the extension maps to user-facing text.
- Content and page scripts never see this protocol or any token, consistent
  with the existing runtime protocol boundary.

## Platform feasibility

Credential storage must use the operating system facility on each platform,
with no plaintext fallback when it is unavailable:

- macOS: Keychain Services. Distribution implies code signing and
  notarization decisions.
- Windows: Credential Manager or DPAPI-backed storage. Distribution implies
  installer and code signing decisions, plus the registry based host
  registration Chrome expects.
- Linux: Secret Service over D-Bus where present. Headless, minimal, or
  locked-keyring environments may have no usable service, and that must be a
  clean unavailable state, not a downgrade.

Open platform questions for the spike, in order:

1. Which single platform proves the shape first, based on where the manual
   SIWC smoke test actually runs?
2. What implementation language gives a small, reproducibly built,
   signable binary without a large runtime, and what does its keychain
   library support on each platform?
3. How are helper updates delivered and verified, and how does the extension
   behave while helper and extension versions are out of step?
4. What does uninstall remove, and what orphaned keychain entry remains if
   the user deletes the extension first? Document the manual cleanup.

## Threat notes

- `allowed_origins` controls which extensions Chrome will connect. It is not
  proof against other software running as the same operating system user,
  which can generally invoke the helper binary or read user keychain items
  subject to platform access controls. Local malware with user privileges is
  out of scope, and the design must say so rather than imply otherwise.
- The helper must validate every field it receives anyway. A caller-supplied
  client identifier or installation identifier is a binding check, not an
  authentication credential.
- Rejecting a mismatched installation identifier only rejects mismatched
  local metadata. The identifier is not authentication, and this check
  does not prevent replay of a copied bearer token elsewhere. The design
  must not claim otherwise; any protection against copied tokens has to
  come from the credential format and provider controls, checked against
  current SIWC guidance at the feasibility gate.
- Cancellation and logout semantics from `docs/threat-model.md` still apply:
  deleting credentials must stop new work, and in-flight requests keep their
  existing abort behaviour.

## Testing plan

Synthetic data only. Real SIWC credentials never enter tests, CI, fixtures,
or logs, per `docs/development-rules.md`.

- Protocol unit tests: strict schema rejection, unknown operations, oversized
  and truncated frames, version mismatch, generation conflicts.
- A fake keychain backend for deterministic tests, plus one real backend
  test per supported platform in its own CI job.
- Lifecycle tests: store, load, replace, delete, logout deletion failure,
  browser restart persistence with a synthetic bundle, helper missing,
  helper outdated.
- Security tests: no token material in logs or error messages, no network
  calls from the helper, page-originated messages cannot reach the protocol.

## Spike slices and gates

Each slice is separately reviewable and stops at its gate:

1. Decision gate: OpenAI answer on browser credential handling, plus the
   persistent login product decision. No answer, no build.
2. Protocol slice: schemas and fake host in this repository, still no
   `nativeMessaging` permission and no real keychain access.
3. One platform proof: real keychain store, load, and delete with a
   synthetic bundle, manually installed, no installer yet.
4. Distribution proof: signed build, install and uninstall, version
   handshake against the extension, missing-helper UX.
5. Only then, a manual local SIWC smoke test by a human with a real account,
   following the same rules as the browser-only spike.

Kill criteria: OpenAI accepts the browser-only design, signing or installer
cost outweighs the persistence benefit, a target platform has no acceptable
keychain path, or store review rejects the companion model. Any of these
closes this design as not built, which is a successful outcome for a fallback.

## Non-goals

- No native host, installer, permission, or protocol code in this change.
- No live sign-in, token, or inference work.
- No full-page translation UX, which remains behind the SIWC gate.
- No analytics, telemetry, or developer backend, in the helper or elsewhere.

## Mobile additive suite (proposed, not approved)

A mobile app would be an additive suite member, not a pivot away from the
extension. The extension stays, and the existing translation provider
contract, fake provider, and batching and validation logic are the shared
core. Shared across platforms: protocol and test fixtures, language and
model UX. Not shared: DOM or capture code, and no cross-platform runtime
abstraction until a second real consumer proves the need.

Android first, native Kotlin, smallest real slice first:

1. User-selected text or image through share or import, on-device OCR,
   fake translator. No capture permission yet.
2. Only after that, explicit opt-in MediaProjection for a selected app or
   window, local OCR and diff, bounded user-visible output. Stop on OS
   revoke, respect FLAG_SECURE, no continuous hidden capture and no
   overlay over protected windows. Android 14 and later session consent
   and foreground service rules apply:
   https://developer.android.com/media/grow/media-projection
3. Avoid AccessibilityService until proven necessary and approved. Play
   accessibility policy requires declaration, consent, and preferring a
   narrower API:
   https://support.google.com/googleplay/android-developer/answer/16558241

iOS starts with share or action extension plus selected screenshot OCR.
ScreenCaptureKit full-display capture exists in iOS 27 and later samples
(https://developer.apple.com/documentation/screencapturekit/capturing-screen-content-on-ios),
but screen capture is not an arbitrary cross-app translation overlay, and
Apple screen recording consent and indicator rules apply
(https://developer.apple.com/app-store/review/guidelines/). iOS capture
needs its own feasibility test, with no parity claim against Android.

Provider choice is explicit per session. Sign in with ChatGPT plan scopes
and the supported exact loopback callback remain a hard gate
(https://developers.openai.com/siwc/token-sharing-open-source/sign-in and
the profiles and sessions docs); no browser storage tokens. BYOK is a
separate credential path, only for provider contracts that explicitly
support client usage. OpenAI guidance says no client-side API keys
(https://help.openai.com/en/articles/5112595-best-practices-for-api-key-safety),
so check each provider before implementation: no embedded developer keys
and no secret proxy by default. Native secrets live in Keychain or
Keystore-backed encrypted storage, never in logs or sync, and the
extension credential strategy is reviewed separately. Send only selected
text to the configured provider after user consent; no raw screenshot
when local OCR suffices.

Plan phases, each separately gated:

1. Existing extension SIWC qualification.
2. Native offline import, OCR, and fake provider.
3. Selected capture feasibility per platform.
4. Approved provider-specific credential and inference path.
5. Dynamic UI.

No mobile code, credentials, or paid calls until Tai directly confirms
this expanded design and the policy gates. Platform limits above are the
honest roadmap; do not market capture or overlay behaviour a platform
does not allow.
