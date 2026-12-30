# Architecture

## Goal

Glotterfly is intended to be a self-contained Manifest V3 webpage translator that sends only user-authorized page text directly from the user's browser to OpenAI through Sign in with ChatGPT (SIWC). There is no developer translation proxy in the target architecture.

## Trust boundaries

```text
webpage (hostile/untrusted)
  -> injected page/content logic (untrusted input collector)
  -> validated runtime protocol
  -> privileged extension runtime
       -> SIWC credentials (never exposed to page code)
       -> fixed OpenAI endpoints only
  -> validated model output
  -> safe DOM renderer using textContent
```

The privileged runtime must not accept arbitrary fetch URLs from page-controlled messages. OAuth credentials never cross into page code.

## Packages

- `auth-siwc`: OAuth transaction construction, PKCE, callback validation, DNR loopback interception primitives, token response validation, refresh serialization, revocation plumbing, and cryptographic ID-token validation with the reviewed `jose` dependency pinned to the official issuer and JWKS.
- `openai-transport`: fixed OpenAI model/Responses transport, structured errors, and SSE handling.
- `dom`: conservative readable-block discovery, segmentation, placeholder protection, ephemeral cache, dynamic-page observation, and non-destructive rendering.
- `translation`: provider interface, fake provider, context-aware batching, versioned prompt, result validation, and bounded concurrency.
- `protocol`: runtime message schemas at extension trust boundaries.
- `orchestrator`: composition of SIWC sign-in, ID-token validation, model listing, and one streamed response, storing nothing and returning no token material. Proven with synthetic fixtures only.
- `apps/extension`: WXT MV3 shell and UI entrypoints. The privileged background runtime is wired to the orchestrator behind the runtime protocol, with a null production session provider, so live sign-in and inference stay unreachable.

## Page access

Glotterfly uses `activeTab` plus `scripting` for manual translation. The translation script is an unlisted WXT entrypoint injected only after a user action. The extension does not request `<all_urls>`.

## Credential storage

Production credential storage is unresolved by design, and no live credential is stored today. A future feasibility step may test `chrome.storage.session` for browser-session-only credentials because it is memory-backed across service-worker eviction, but that must not be described as production-compliant until OpenAI confirms the interpretation. `storage.local`, IndexedDB, CacheStorage, page storage, and sync storage are not acceptable token stores under the current design.

Ordinary non-secret settings may be stored in `storage.local`, including target language, display mode, selected model, opaque installation host identifier, and issued SIWC client identifier.

## Translation pipeline

```text
user activation
 -> discover readable semantic blocks
 -> filter editable/code/extension-owned content
 -> normalize and assign opaque IDs
 -> protect URLs/variables/placeholders
 -> context-aware batches
 -> provider
 -> validate exact IDs/placeholders
 -> memory cache
 -> render translated text non-destructively
```

Initial batching targets are conservative defaults, not vendor limits: about 12k source characters or 60 semantic blocks per batch with two concurrent requests.
