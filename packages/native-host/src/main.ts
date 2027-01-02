import { runNativeHostOverStdio } from "./stdio-entry.ts";

// No auth or store configuration, even when synthetic environment variables exist.
runNativeHostOverStdio();
