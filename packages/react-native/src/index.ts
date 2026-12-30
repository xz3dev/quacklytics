import manifest from "../package.json";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { AppState, Platform } from "react-native";
import { z } from "zod";

export interface ReactNativeClientOptions {
  hostname: string;
  apiKey: string;
  consent: "granted";
  appVersion: string;
  randomUUID?: () => string;
}
export type ReactNativeProperties = Record<string, string | number | boolean>;
export interface ReactNativeClient {
  screen(name: string): void;
  tap(control?: string): void;
  track(name: string, properties?: ReactNativeProperties): void;
  identify(userId: string): void;
  reset(): void;
  flush(): Promise<void>;
  revokeConsent(): Promise<void>;
  destroy(): void;
}

const properties = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
  .refine((value) => !("$context" in value));
const user = z.string().min(1).max(300);
const page = z.object({
  title: z.string(),
  path: z.string(),
  url: z.string(),
  referrer: z.string(),
  pageViewId: z.uuid(),
});
const uuid = z.uuid();
const base = z.object({
  id: z.uuid(),
  timestamp: z.iso.datetime(),
  anonymousId: z.uuid(),
});
const operation = z.discriminatedUnion("kind", [
  base.extend({
    kind: z.literal("identify"),
    userId: user,
    traits: z.object({}),
  }),
  base.extend({
    kind: z.literal("event"),
    eventType: z.string().min(1).max(200),
    sessionId: z.uuid(),
    userId: user.optional(),
    properties,
    context: z.object({
      sdk: z.object({
        name: z.literal("@quacklytics/client"),
        version: z.string(),
      }),
      os: z.string(),
      deviceType: z.literal("mobile").optional(),
      page: page.optional(),
    }),
  }),
]);
const batch = z.object({
  protocolVersion: z.literal(1),
  requestId: z.uuid(),
  operations: z.array(operation).min(1).max(20),
});
const snapshot = z.object({
  anonymousId: z.uuid(),
  sessionId: z.uuid(),
  lastActivity: z.number(),
  userId: user.optional(),
  pending: z.array(operation).max(1000),
  sending: batch.optional(),
  // Process rejected operations individually before later captures.
  isolated: z.array(operation).max(20).default([]),
  repairing: z.boolean().default(false),
});
type State = z.infer<typeof snapshot>;
const count = z.number().int().nonnegative();
const acknowledgment = z.object({
  committed: count,
  duplicates: count,
  rejected: count.default(0),
  revision: count,
});

function platformUUID(): string {
  const crypto = globalThis.crypto;
  if (typeof crypto?.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 15) | 64;
  bytes[8] = ((bytes[8] ?? 0) & 63) | 128;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

function fresh(randomUUID: () => string): State {
  return {
    anonymousId: randomUUID(),
    sessionId: randomUUID(),
    lastActivity: Date.now(),
    pending: [],
    isolated: [],
    repairing: false,
  };
}
// Serialize storage across a destroy/recreate cycle, even during cold startup.
const writes = new Map<string, Promise<void>>();
const clients = new Map<string, ReactNativeClient>();
const noop = () => {};
const disabled: ReactNativeClient = {
  screen: noop,
  tap: noop,
  track: noop,
  identify: noop,
  reset: noop,
  flush: async () => {},
  revokeConsent: async () => {},
  destroy: noop,
};

function invalidSetup(): ReactNativeClient {
  if (typeof __DEV__ !== "undefined" && __DEV__) {
    console.warn(
      "Quacklytics is inactive. Check the hostname, API key, app version and UUID provider.",
    );
  }
  return disabled;
}

export function createReactNativeClient(
  options: ReactNativeClientOptions,
): ReactNativeClient {
  try {
    if (Platform.OS === "web" && !("window" in globalThis)) return disabled;
    const { hostname, apiKey, consent, appVersion } = options;
    if (consent !== "granted") return disabled;
    if (!apiKey.trim() || !hostname.trim() || typeof appVersion !== "string")
      return invalidSetup();
    // Older native URL implementations lack origin and credentials accessors.
    const host = hostname.trim().split(/[?#]/, 1)[0] ?? "";
    const match =
      /^(?:(https?):\/\/)?([a-z0-9._-]+|\[[a-f0-9:]+\])(?::(\d{1,5}))?(\/[^\s\\]*)?$/i.exec(
        host,
      );
    if (!match || !match[2] || (match[3] && Number(match[3]) > 65535))
      return invalidSetup();
    const origin =
      (match[1] ?? "https").toLowerCase() +
      "://" +
      match[2].toLowerCase() +
      (match[3] ? ":" + match[3] : "");
    const endpoint =
      origin + (match[4] ?? "").replace(/\/+$/, "") + "/api/ingest";
    const key = "ql:react-native:v1:" + endpoint + ":" + apiKey;
    const existing = clients.get(key);
    if (existing) return existing;
    const generate = options.randomUUID ?? platformUUID;
    const randomUUID = () => uuid.parse(generate());
    const client = start(key, endpoint, apiKey, appVersion, randomUUID);
    clients.set(key, client);
    return client;
  } catch {
    return invalidSetup();
  }
}

function start(
  key: string,
  endpoint: string,
  apiKey: string,
  appVersion: string,
  randomUUID: () => string,
): ReactNativeClient {
  // Validate the provider before registering listeners or caching this client.
  let state = fresh(randomUUID);
  let currentPage: z.infer<typeof page> | undefined;
  let stopped = false;
  let purged = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;
  let running: Promise<void> | undefined;
  let delay = 1000;
  let retryAfter = 0;
  let tail = writes.get(key) ?? Promise.resolve();
  const web = Platform.OS === "web";
  const locks = web ? globalThis.navigator?.locks : undefined;
  let lastRead: string | null | undefined;
  const deferred: Array<() => Promise<void>> = [];
  function exclusive(task: () => Promise<void>) {
    return locks ? locks.request(key, task) : task();
  }
  async function restore() {
    if (!web && lastRead !== undefined) return;
    const raw = await AsyncStorage.getItem(key);
    if (raw === lastRead) return;
    if (raw === null && lastRead !== undefined) {
      // Another tab purged the project. Never restore its previous identity.
      purged = true;
      destroy();
      return;
    }
    lastRead = raw;
    if (!raw) return;
    try {
      const restored = snapshot.parse(JSON.parse(raw));
      if (restored.anonymousId !== state.anonymousId) currentPage = undefined;
      state = restored;
    } catch {
      state = fresh(randomUUID);
      currentPage = undefined;
    }
  }
  function serialize(task: () => Promise<void>, capture = false) {
    tail = tail
      .then(() =>
        exclusive(async () => {
          if (purged) return;
          // A failed read must never authorize overwriting an unknown snapshot.
          // Replay queued calls in order once storage is readable again.
          try {
            await restore();
          } catch {
            if (capture && deferred.length < 1000) deferred.push(task);
            schedule(1000);
            return;
          }
          if (purged) return;
          while (deferred.length) await deferred.shift()?.().catch(noop);
          await task();
        }),
      )
      .catch(noop);
    writes.set(key, tail);
    return tail;
  }
  async function save() {
    const raw = JSON.stringify(state);
    try {
      await AsyncStorage.setItem(key, raw);
      lastRead = raw;
    } catch {
      /* Keep the unsaved state in memory. */
    }
  }
  function schedule(ms: number) {
    if (stopped || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void flush();
    }, ms);
  }
  function enqueue(item: z.infer<typeof operation>) {
    // A conservative UTF-8 bound also works on engines without TextEncoder.
    if (JSON.stringify(item).length > 16000 || state.pending.length >= 1000)
      return false;
    state.pending.push(item);
    if (JSON.stringify(state).length > 330000) {
      state.pending.pop();
      return false;
    }
    schedule(5000);
    return true;
  }
  function capture(
    eventType: string,
    props: ReactNativeProperties = {},
    screen?: string,
  ) {
    if (stopped) return;
    const time = Date.now();
    const parsed = properties.safeParse(props);
    if (!parsed.success) return;
    serialize(async () => {
      if (state.sending || state.isolated.length || state.pending.length)
        schedule(5000);
      if (time - state.lastActivity >= 1800000 || time < state.lastActivity)
        state.sessionId = randomUUID();
      const path = screen ? "/" + screen.replace(/^\/+/, "") : "";
      const next = screen
        ? {
            title: screen,
            path,
            url: "app://screen" + path,
            referrer: currentPage?.url ?? "",
            pageViewId: randomUUID(),
          }
        : currentPage;
      const os = Platform.OS;
      if (
        !enqueue({
          kind: "event",
          id: randomUUID(),
          timestamp: new Date(time).toISOString(),
          eventType,
          anonymousId: state.anonymousId,
          sessionId: state.sessionId,
          userId: state.userId,
          properties: {
            ...parsed.data,
            appVersion,
            ...(next ? { screen: next.title } : {}),
          },
          // Protocol v1 requires the client family literal.
          context: {
            sdk: { name: "@quacklytics/client", version: manifest.version },
            os: os === "ios" ? "iOS" : os === "android" ? "Android" : os,
            ...(os === "web" ? {} : { deviceType: "mobile" as const }),
            page: next,
          },
        })
      )
        return;
      currentPage = next;
      state.lastActivity = time;
      await save();
    }, true);
  }
  function rotate() {
    state = {
      ...fresh(randomUUID),
      pending: state.pending,
      isolated: state.isolated,
      repairing: state.repairing,
      sending: state.sending,
    };
    currentPage = undefined;
  }
  async function deliver() {
    while (!stopped) {
      let request: State["sending"];
      await serialize(async () => {
        if (!state.sending && state.isolated.length) {
          const requestId = randomUUID();
          const item = state.isolated.shift();
          if (item)
            state.sending = {
              protocolVersion: 1,
              requestId,
              operations: [item],
            };
          await save();
        } else if (!state.sending && state.pending.length) {
          const requestId = randomUUID();
          const operations: z.infer<typeof operation>[] = [];
          let size = 0;
          while (state.pending[0] && operations.length < 20) {
            size += JSON.stringify(state.pending[0]).length + 1;
            if (size > 18000 && operations.length) break;
            operations.push(state.pending[0]);
            state.pending.shift();
          }
          state.sending = {
            protocolVersion: 1,
            requestId,
            operations,
          };
          await save();
        }
        request = state.sending;
      });
      if (!request || stopped) return;
      const active = new AbortController();
      controller = active;
      const timeout = setTimeout(() => active.abort(), 10000);
      try {
        const response = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-API-KEY": apiKey },
          body: JSON.stringify(request),
          signal: active.signal,
        });
        if (response.ok) {
          const ack = acknowledgment.parse(await response.json());
          if (
            ack.committed + ack.duplicates + ack.rejected !==
            request.operations.length
          )
            throw Error("Incomplete acknowledgment");
        } else if (![400, 409, 413, 422].includes(response.status)) {
          const header = response.headers.get("Retry-After");
          if (header) {
            const until = /^\d+$/.test(header)
              ? Date.now() + Number(header) * 1000
              : Date.parse(header);
            if (Number.isFinite(until)) retryAfter = until;
          }
          throw Error("Retry delivery");
        }
        if (stopped) return;
        const sent = request;
        await serialize(async () => {
          // A second tab may already have acknowledged this request.
          if (state.sending?.requestId !== sent.requestId) return;
          const item = sent.operations[0];
          if (!response.ok && !state.repairing) {
            if (sent.operations.length > 1) {
              state.isolated.unshift(...sent.operations);
            } else if (
              response.status === 409 &&
              item?.kind === "event" &&
              item.userId
            ) {
              // A restored server may lack the identify link. Retry once
              // atomically with the original event, even after local logout.
              const identify = {
                kind: "identify" as const,
                id: randomUUID(),
                timestamp: item.timestamp,
                anonymousId: item.anonymousId,
                userId: item.userId,
                traits: {},
              };
              state.sending = {
                protocolVersion: 1,
                requestId: randomUUID(),
                operations: [identify, item],
              };
              state.repairing = true;
              await save();
              return;
            }
          }
          if (
            response.status === 409 &&
            (state.repairing || item?.kind === "identify") &&
            item?.anonymousId === state.anonymousId
          )
            rotate();
          state.repairing = false;
          state.sending = undefined;
          await save();
        });
        delay = 1000;
        retryAfter = 0;
      } finally {
        clearTimeout(timeout);
        controller = undefined;
      }
    }
  }
  function flush(): Promise<void> {
    if (stopped) return Promise.resolve();
    if (running) {
      const captures = tail;
      return running
        .then(() => captures)
        .then(() => {
          if (!stopped && state.pending.length && !state.sending)
            return flush();
        });
    }
    clearTimeout(timer);
    timer = undefined;
    if (retryAfter > Date.now()) {
      schedule(Math.min(2147483647, retryAfter - Date.now()));
      return tail;
    }
    running = deliver()
      .catch(() => {
        clearTimeout(timer);
        timer = undefined;
        schedule(
          Math.min(2147483647, Math.max(delay, retryAfter - Date.now())),
        );
        delay = Math.min(delay * 2, 60000);
      })
      .finally(() => {
        running = undefined;
      });
    return running;
  }
  function safe(action: () => void) {
    if (stopped) return;
    try {
      action();
    } catch {
      /* Analytics must never interrupt the host. */
    }
  }
  function destroy() {
    if (stopped) return;
    stopped = true;
    clients.delete(key);
    clearTimeout(timer);
    controller?.abort();
    try {
      subscription?.remove();
    } catch {}
    void tail.then(() => {
      if (writes.get(key) === tail) writes.delete(key);
    });
  }
  let subscription: { remove(): void } | undefined;
  safe(() => {
    let opened = AppState.currentState === "active";
    let background = false;
    if (opened) capture("app_opened");
    subscription = AppState.addEventListener("change", (status) =>
      safe(() => {
        if (status === "active" && !opened) {
          opened = true;
          capture("app_opened");
        } else if (status === "background" && opened && !background) {
          background = true;
          capture("app_backgrounded");
          void flush();
        } else if (status === "active" && background) {
          background = false;
          capture("app_foregrounded");
          void flush();
        }
      }),
    );
  });
  return {
    screen(name) {
      safe(() => {
        if (typeof name === "string" && name.trim() && name.length <= 300)
          capture("$pageview", {}, name);
      });
    },
    tap(control) {
      safe(() =>
        capture("$click", {
          tagName: "button",
          ...(control ? { control } : {}),
        }),
      );
    },
    track(name, props) {
      safe(() => {
        if (
          typeof name === "string" &&
          name.trim() &&
          name.length <= 200 &&
          !name.startsWith("$")
        )
          capture(name, props);
      });
    },
    identify(userId) {
      safe(() => {
        if (!user.safeParse(userId).success || !userId.trim()) return;
        const time = Date.now();
        serialize(async () => {
          if (state.userId && state.userId !== userId) rotate();
          if (
            enqueue({
              kind: "identify",
              id: randomUUID(),
              timestamp: new Date(time).toISOString(),
              anonymousId: state.anonymousId,
              userId,
              traits: {},
            })
          ) {
            state.userId = userId;
          }
          await save();
        }, true);
      });
    },
    reset() {
      safe(() => {
        serialize(async () => {
          rotate();
          await save();
        }, true);
      });
    },
    flush,
    destroy,
    async revokeConsent() {
      if (stopped) return;
      purged = true;
      destroy();
      const removal = tail.then(() =>
        exclusive(() => AsyncStorage.removeItem(key)),
      );
      const barrier = removal.catch(noop);
      writes.set(key, barrier);
      try {
        await removal;
      } finally {
        if (writes.get(key) === barrier) writes.delete(key);
      }
    },
  };
}
