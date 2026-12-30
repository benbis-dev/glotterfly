import { NativeHostSession } from "./host.ts";
import { runNativeHostOverStdio, validateCallerOrigin } from "./stdio-entry.ts";

// Candidate TS/Node host entrypoint, and the only entrypoint the
// launcher and host manifest name. It passes no auth configuration
// and no synthetic account store, so sign-in and refresh stay
// unavailable here and no account state is read or written. The
// synthetic account store prototype lives behind synthetic-main.ts,
// which nothing registers or ships as the product host.
validateCallerOrigin(process.argv);
runNativeHostOverStdio((emit, onFatal) => new NativeHostSession(emit, { onFatal }));
