# Native host prototype

Candidate TypeScript and Node host for the native token broker in
`docs/native-token-broker-decision.md`. Synthetic only: fake
translation, no credentials, no provider calls, no persistence.
Slice 2 adds a synthetic loopback OAuth flow (`src/oauth.ts`) behind a
test-only seam; the entrypoint passes no auth configuration, so
sign-in stays unavailable when the host is run directly.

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

Automated Windows transport witness, not yet run:
`tests/windows/native-messaging-witness.mjs` is the witness script,
and the isolated workflow that would run it on a `windows-2025`
runner is prepared but is not in the repository yet, so no
automated Windows run has happened and no Windows pass is claimed.
When that workflow lands, this paragraph must be reconciled with
it. The witness registers the fixture host per user (HKCU,
Chromium key) for the exact fixture
extension ID in Playwright Chromium, drives a real `connectNative`
port through the candidate `.cmd` launcher, and removes the
registration again. Playwright Chromium is not Chrome stable (Chrome
stable removed `--load-extension` in Chrome 137), and a Windows
Server 2025 runner with admin rights and UAC off does not qualify a
clean Windows 11 standard-user install, SmartScreen, a machine
without Node, or signed packaging. The manual Chrome check above is
still required before any claim that the Windows Chrome path works
end to end.
