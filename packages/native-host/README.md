# Native host prototype

Candidate TypeScript and Node host for the native token broker in
`docs/native-token-broker-decision.md`. Synthetic only: fake
translation, no credentials, no provider calls, no persistence.
Slice 2 adds a synthetic loopback OAuth flow (`src/oauth.ts`) behind a
test-only seam; the entrypoint passes no auth configuration, so
sign-in stays unavailable when the host is run directly. Slice 4 adds
a synthetic account store and cross-process locking prototype
(`src/synthetic-account-store.ts`) behind the clearly named synthetic
entrypoint `src/synthetic-main.ts`, which nothing registers or ships
as the product host; it runs only with host-side test configuration
pointing at a disposable directory, holds no real credential and
claims no operating system protection. See
`docs/native-token-broker-decision.md` for scope and the explicit
platform limitation.

Run it directly (Node 22.18 or later, type stripping):

```bash
node src/main.ts
```

It speaks Chrome native messaging framing on stdin and stdout and
prints nothing else. Stdout purity is a hard requirement.

Manual disposable Windows check, Chrome only:

1. Load `tests/fixtures/native-messaging-extension/` as an unpacked
   extension in a disposable Chrome profile. Record its exact ID.
2. Register the host per-user with that ID:
   `scripts\register-windows.ps1 -ExtensionId <id> -LauncherPath <abs path to scripts\host-launcher.cmd>`
3. Open the fixture popup and run Hello, Status and Fake translate.
4. Remove the registration:
   `scripts\register-windows.ps1 -Unregister`

Nothing here is installed on a user's machine by the product, and
the product extension does not request `nativeMessaging`.

Automated Windows transport witness:
`tests/windows/native-messaging-witness.mjs` registers the fixture
host per user (HKCU, Chromium key) for the exact fixture extension
ID in Playwright Chromium, drives a real `connectNative` port
through the candidate `.cmd` launcher, and removes the registration
again. It passed once at PR #19 head
`e96373db047b4e39a482cdd5854edc7d92f29121` on Windows Server 2025
x64 with Node 24.24.0 and Playwright Chromium 151.0.7922.34:
https://github.com/benbis-dev/glotterfly/actions/runs/52770195387
(job 163332731202). This repository does not include a Windows
workflow for the witness, so that run is retained evidence, not a
recurring check.

To run it manually, use only an isolated disposable Windows machine
or VM, from the repository root:

```powershell
pnpm install --frozen-lockfile
pnpm exec playwright install chromium
node tests/windows/native-messaging-witness.mjs
```

Playwright Chromium is not Chrome stable (Chrome stable removed
`--load-extension` in Chrome 137), and the Chromium HKCU key is not
the Google Chrome key the manual script writes. The recorded run
does not qualify a clean Windows 11 standard-user install,
SmartScreen, a machine without Node, signed packaging, an installer,
or live OAuth. The manual Chrome check above is still required
before any claim that the Windows Chrome path works end to end.
