# @quacklytics/react-native

Install the SDK and AsyncStorage. On bare React Native, install a secure random values provider if your runtime lacks Web Crypto.

```sh
npm install @quacklytics/react-native @react-native-async-storage/async-storage react-native-get-random-values
npx pod-install
```

Import `react-native-get-random-values` once at the top of the native entry file and rebuild the native app. Run the pod installation step for iOS.

For Expo, use the Expo modules compatible with your SDK.

```sh
npx expo install expo-crypto @react-native-async-storage/async-storage
npm install @quacklytics/react-native
```

Expo apps can provide UUIDs directly.

```ts
import { randomUUID } from "expo-crypto";
import { createReactNativeClient } from "@quacklytics/react-native";

const analytics = createReactNativeClient({
  hostname: "https://analytics.example.com",
  apiKey: "PROJECT_INGESTION_KEY",
  consent: "granted",
  appVersion: "1.0.0",
  randomUUID,
});
```

The default uses the runtime's `crypto.randomUUID` or `crypto.getRandomValues`. Without a working UUID provider the client stays inactive.

Create one client per project on the device or in the web client after consent. Use a project ingestion key. For Expo web, allow the app origin in the project's CORS settings.

```ts
import { createReactNativeClient } from "@quacklytics/react-native";

const analytics = createReactNativeClient({
  hostname: "https://analytics.example.com",
  apiKey: "PROJECT_INGESTION_KEY",
  consent: "granted",
  appVersion: "1.0.0",
});

analytics.screen("Home");
analytics.tap("start_trial");
analytics.identify("user-123");
analytics.track("trial_started", { days: 7 });
analytics.reset(); // Sign out
```

Call `screen` from navigation and `tap` from press handlers. Use stable names without personal data. The SDK reads no UI text. Screen views and taps produce `$pageview` and `$click`. Events carry `appVersion`, the current `screen` when available, and platform OS in `$context.os`. Web reports `web`. AppState drives `app_backgrounded` and `app_foregrounded` and triggers delivery. The first active state records `app_opened`. Server rendering stays inactive.

## Delivery and identity

Capture calls return immediately. AsyncStorage keeps a project-specific identity and a session that renews after 30 minutes idle. Call `reset()` at sign-out to rotate identity and clear the current screen. Queued events keep their original identity.

For consent withdrawal, call `await analytics.revokeConsent()` on the active client. This stops collection and removes the local identity, session and queued events. Handle a rejected promise if storage cannot delete the data. Events already delivered remain on the server. Create a client again only after renewed consent.

Delivery runs after five seconds and retries transient failures with exponential backoff. `await analytics.flush()` attempts delivery and resolves even on failure. `analytics.destroy()` stops listeners and delivery. Flush first for a final delivery attempt.

- The client skips new operations above 16,000 serialized UTF-16 code units, beyond 1,000 pending operations, or when the snapshot would exceed 330,000 code units.
- A failed storage read delays delivery until the client can recover the saved queue. Unsaved calls remain in memory and can be lost when the process exits.
- Web tabs coordinate updates using Web Locks where available. Use a single active tab in browsers without Web Locks.

From the analytics repository run `bun run --cwd packages/react-native test`, then run `npm pack` inside `packages/react-native`.

Download a pinned tarball from [GitHub Releases](https://github.com/xz3dev/quacklytics/releases/tag/react-native-v0.1.0) if you vendor dependencies.
