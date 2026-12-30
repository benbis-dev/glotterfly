# Native host prototype

Candidate TypeScript and Node host for the native token broker in
`docs/native-token-broker-decision.md`. Synthetic only: fake
translation, no credentials, no provider calls, no persistence.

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
