import { expect, mock, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

let readBlocked = false;
let initialState = "active";
const storage = new Map<string, string>();
const listeners = new Set<(status: string) => void>();
const Platform = { OS: "ios" };

mock.module("@react-native-async-storage/async-storage", () => ({
  __esModule: true,
  default: {
    async removeItem(key: string) {
      storage.delete(key);
    },
    async getItem(key: string) {
      if (readBlocked) throw Error("Storage unavailable");
      return storage.get(key) ?? null;
    },
    async setItem(key: string, value: string) {
      storage.set(key, value);
    },
  },
}));
mock.module("react-native", () => ({
  Platform,
  AppState: {
    get currentState() {
      return initialState;
    },
    addEventListener(_: string, listener: (status: string) => void) {
      listeners.add(listener);
      return { remove: () => listeners.delete(listener) };
    },
  },
}));

test("React Native persists and replays an unacknowledged request through HTTP and SQLite", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rn-ingest-"));
  const old = process.env.DATA_DIR;
  process.env.DATA_DIR = dir;
  const { projectDatabase, closeDatabases } =
    await import("../../apps/web/src/server/db/database");
  const { processIngestion } =
    await import("../../apps/web/src/server/ingestion/process");
  const { createReactNativeClient } = await import("./dist/index.js");
  const { RequestError } = await import("../../apps/web/src/server/errors");
  const db = await projectDatabase("mobile");
  const requests: string[] = [];
  let error: unknown;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (
        req.method !== "POST" ||
        new URL(req.url).pathname !== "/service/api/ingest" ||
        req.headers.get("X-API-KEY") !== "write-key"
      )
        return new Response(null, { status: 403 });
      const body = await req.text();
      requests.push(body);
      try {
        const ack = processIngestion(db, JSON.parse(body));
        if (requests.length === 1) return new Response(null, { status: 503 });
        return Response.json(ack);
      } catch (e) {
        if (e instanceof RequestError)
          return new Response(e.message, { status: e.status });
        error = e;
        return new Response(null, { status: 500 });
      }
    },
  });
  const options = {
    hostname: server.url.origin + "/service/",
    apiKey: "write-key",
    consent: "granted",
    appVersion: "2.3.1",
  } as const;
  let client = createReactNativeClient(options);
  const rows = () =>
    z
      .array(
        z.object({
          event_type: z.string(),
          session_id: z.string(),
          person_id: z.string(),
          properties: z.string(),
        }),
      )
      .parse(
        db
          .query(
            "SELECT event_type,session_id,coalesce('user:'||l.user_id,e.anonymous_id) AS person_id,properties FROM events e LEFT JOIN identity_links l ON l.anonymous_id=e.anonymous_id ORDER BY e.rowid",
          )
          .all(),
      );
  try {
    expect(client.screen("Home")).toBeUndefined();
    client.tap("start");
    client.identify("alice");
    const props = { answer: 42, enabled: true };
    client.track("completed", props);
    props.answer = 0;
    client.track("$bad");
    client.track("invalid", { $context: "spoof" });
    await client.flush();
    expect(error).toBeUndefined();
    expect(
      rows()
        .map((row) => row.event_type)
        .sort(),
    ).toEqual(["$click", "$pageview", "app_opened", "completed"]);
    const first = rows();
    expect(
      JSON.parse(
        first.find((row) => row.event_type === "$click")?.properties ?? "",
      ),
    ).toMatchObject({
      tagName: "button",
      control: "start",
      appVersion: "2.3.1",
      screen: "Home",
      $context: { os: "iOS", page: { path: "/Home", title: "Home" } },
    });
    expect(
      JSON.parse(
        first.find((row) => row.event_type === "completed")?.properties ?? "",
      ),
    ).toMatchObject({ answer: 42, enabled: true });
    client.destroy();
    expect(listeners.size).toBe(0);
    client.track("ignored");
    const saved = new Map(storage);
    readBlocked = true;
    client = createReactNativeClient(options);
    await client.flush();
    expect(storage).toEqual(saved);
    expect(requests).toHaveLength(1);
    readBlocked = false;
    await client.flush();
    expect(error).toBeUndefined();
    expect(requests.length).toBe(3);
    expect(JSON.parse(requests[1] ?? "")).toEqual(
      JSON.parse(requests[0] ?? ""),
    );
    expect(rows()).toHaveLength(5);
    expect(new Set(rows().map((row) => row.person_id))).toEqual(
      new Set(["user:alice"]),
    );
    expect(new Set(rows().map((row) => row.session_id)).size).toBe(1);
    for (const state of [
      "inactive",
      "background",
      "background",
      "active",
      "active",
    ])
      for (const listener of listeners) listener(state);
    await client.flush();
    expect(
      rows()
        .slice(5)
        .map((row) => row.event_type)
        .sort(),
    ).toEqual(["app_backgrounded", "app_foregrounded"]);
    db.run("DELETE FROM identity_links");
    client.track("after_restore");
    await client.flush();
    expect(rows().at(-1)).toMatchObject({
      event_type: "after_restore",
      person_id: "user:alice",
    });
    client.reset();
    client.tap();
    await client.flush();
    expect(rows().at(-1)?.person_id).not.toBe("user:alice");
    expect(rows().at(-1)?.session_id).not.toBe(first[0]?.session_id);
    client.destroy();
    Platform.OS = "web";
    const ssr = createReactNativeClient(options);
    await ssr.flush();
    expect(listeners.size).toBe(0);
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {},
    });

    client = createReactNativeClient(options);
    client.screen("Settings");
    await client.flush();
    expect(error).toBeUndefined();
    expect(
      JSON.parse(
        rows()
          .slice(9)
          .find((row) => row.event_type === "$pageview")?.properties ?? "",
      ),
    ).toMatchObject({ $context: { os: "web", page: { title: "Settings" } } });
    expect(rows().at(-1)?.person_id).toBe(rows()[8]?.person_id);
  } finally {
    client.destroy();
    await server.stop(true);
    readBlocked = false;
    Reflect.deleteProperty(globalThis, "window");
    closeDatabases();
    if (old === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("incomplete acknowledgments retry automatically and projects keep distinct identities", async () => {
  const { createReactNativeClient } = await import("./dist/index.js");
  const requests = z.object({
    requestId: z.uuid(),
    operations: z.array(
      z.object({ anonymousId: z.uuid(), eventType: z.string() }),
    ),
  });
  const received = new Map<string, z.infer<typeof requests>[]>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const key = req.headers.get("X-API-KEY") ?? "";
      const list = received.get(key) ?? [];
      const body = requests.parse(await req.json());
      list.push(body);
      received.set(key, list);
      return Response.json({
        committed:
          key === "one" && list.length === 1 ? 0 : body.operations.length,
        duplicates: 0,
        revision: 1,
      });
    },
  });
  Platform.OS = "android";
  const config = {
    hostname: server.url.origin,
    consent: "granted",
    appVersion: "1",
  } as const;
  const one = createReactNativeClient({ ...config, apiKey: "one" });
  const two = createReactNativeClient({ ...config, apiKey: "two" });
  try {
    one.track("private");
    two.track("other");
    await Promise.all([one.flush(), two.flush()]);
    for (let i = 0; i < 60 && received.get("one")?.length !== 2; i++)
      await Bun.sleep(50);
    const attempts = received.get("one");
    expect(attempts).toHaveLength(2);
    expect(attempts?.[0]).toEqual(attempts?.[1]);
    expect(
      received.get("two")?.[0]?.operations.map((op) => op.eventType),
    ).toEqual(["app_opened", "other"]);
    expect(attempts?.[0]?.operations[0]?.anonymousId).not.toBe(
      received.get("two")?.[0]?.operations[0]?.anonymousId,
    );
  } finally {
    one.destroy();
    two.destroy();
    await server.stop(true);
  }
});

test("bare native random values and an injected Expo UUID provider deliver independent valid batches", async () => {
  const { createReactNativeClient } = await import("./dist/index.js");
  const { sdkRequest } = await import("../tracker/src/protocol");
  const nativeCrypto = globalThis.crypto;
  const received: z.infer<typeof sdkRequest>[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = sdkRequest.parse(await req.json());
      received.push(body);
      return Response.json({
        committed: body.operations.length,
        duplicates: 0,
        revision: 1,
      });
    },
  });
  const config = {
    hostname: server.url.origin,
    consent: "granted",
    appVersion: "2",
  } as const;
  const generated = new Set<string>();
  const randomUUID = () => {
    const id = nativeCrypto.randomUUID();
    generated.add(id);
    return id;
  };
  Platform.OS = "android";
  try {
    Object.defineProperty(globalThis, "crypto", {
      value: {
        getRandomValues: nativeCrypto.getRandomValues.bind(nativeCrypto),
      },
      configurable: true,
    });
    const bare = createReactNativeClient({ ...config, apiKey: "bare" });
    bare.screen("Home");
    await bare.flush();
    bare.destroy();
    Object.defineProperty(globalThis, "crypto", {
      value: undefined,
      configurable: true,
    });
    const inactive = createReactNativeClient({ ...config, apiKey: "expo" });
    inactive.track("no_provider");
    await inactive.flush();
    expect(listeners.size).toBe(0);
    expect(received).toHaveLength(1);
    const expo = createReactNativeClient({
      ...config,
      apiKey: "expo",
      randomUUID,
    });
    expo.identify("first");
    expo.screen("Private");
    expo.identify("second");
    expo.track("signed_in");
    await expo.flush();
    expo.destroy();
    expect(received).toHaveLength(2);
    expect(received[0]?.operations[1]).toMatchObject({
      eventType: "$pageview",
      context: { os: "Android" },
    });
    const ops = received[1]?.operations ?? [];
    expect(ops).toHaveLength(5);
    expect(
      ops.every((op) => generated.has(op.id) && generated.has(op.anonymousId)),
    ).toBe(true);
    expect(ops[2]?.anonymousId).not.toBe(ops[4]?.anonymousId);
    expect(ops[4]).toMatchObject({ userId: "second", eventType: "signed_in" });
    expect(ops[4]).not.toHaveProperty("context.page");
  } finally {
    Object.defineProperty(globalThis, "crypto", {
      value: nativeCrypto,
      configurable: true,
    });
    await server.stop(true);
  }
});

test("rate limits delay lifecycle flushes while retaining captures made offline", async () => {
  const { createReactNativeClient } = await import("./dist/index.js");
  const { sdkRequest } = await import("../tracker/src/protocol");
  const requests: z.infer<typeof sdkRequest>[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = sdkRequest.parse(await req.json());
      requests.push(body);
      if (requests.length === 1)
        return new Response(null, {
          status: 429,
          headers: { "Retry-After": "2" },
        });
      return Response.json({
        committed: body.operations.length,
        duplicates: 0,
        revision: 1,
      });
    },
  });
  const client = createReactNativeClient({
    hostname: server.url.origin,
    apiKey: "limited",
    appVersion: "3",
    consent: "granted",
  });
  try {
    await client.flush();
    client.track("during_backoff");
    for (const listener of listeners) listener("background");
    await client.flush();
    expect(requests).toHaveLength(1);
    for (let i = 0; i < 70 && requests.length < 3; i++) await Bun.sleep(50);
    expect(requests).toHaveLength(3);
    expect(requests[0]).toEqual(requests[1]);
    expect(requests[2]?.operations).toMatchObject([
      { eventType: "during_backoff" },
      { eventType: "app_backgrounded" },
    ]);
  } finally {
    client.destroy();
    await server.stop(true);
  }
});

test("returning after 30 minutes idle starts a new session for the same visitor", async () => {
  const { createReactNativeClient } = await import("./dist/index.js");
  const { sdkRequest } = await import("../tracker/src/protocol");
  const visits: {
    sessionId?: string | undefined;
    anonymousId?: string | undefined;
  }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = sdkRequest.parse(await req.json());
      for (const operation of body.operations)
        if (operation.kind === "event") visits.push(operation);
      return Response.json({
        committed: body.operations.length,
        duplicates: 0,
        revision: 1,
      });
    },
  });
  const config = {
    hostname: server.url.origin,
    apiKey: "session",
    appVersion: "2",
    consent: "granted",
  } as const;
  const now = Date.now();
  let client = createReactNativeClient(config);
  try {
    await client.flush();
    client.destroy();
    setSystemTime(now + 31 * 60 * 1000);
    client = createReactNativeClient(config);
    await client.flush();
    expect(visits).toHaveLength(2);
    expect(visits[0]?.anonymousId).toBe(visits[1]?.anonymousId);
    expect(visits[0]?.sessionId).not.toBe(visits[1]?.sessionId);
  } finally {
    setSystemTime();
    client.destroy();
    await server.stop(true);
  }
});

test("background launches wait for activation, rejected items are isolated, and withdrawal purges offline data", async () => {
  const { createReactNativeClient } = await import("./dist/index.js");
  const { sdkRequest } = await import("../tracker/src/protocol");
  const delivered: string[] = [];
  let offline = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { operations } = sdkRequest.parse(await req.json());
      if (offline) return new Response(null, { status: 503 });
      const events = operations.map((op) =>
        op.kind === "event" ? op.eventType : op.kind,
      );
      if (events.includes("bad")) return new Response(null, { status: 422 });
      delivered.push(...events);
      return Response.json({
        committed: operations.length,
        duplicates: 0,
        revision: 1,
      });
    },
  });
  initialState = "background";
  Platform.OS = "android";
  const config = {
    hostname: server.url.origin,
    apiKey: "withdraw",
    consent: "granted",
    appVersion: "1",
  } as const;
  let client = createReactNativeClient(config);
  try {
    await client.flush();
    expect(delivered).toEqual([]);
    for (const listener of listeners) listener("active");
    client.track("bad");
    client.track("good");
    await client.flush();
    expect(delivered).toEqual(["app_opened", "good"]);
    offline = true;
    client.identify("private-id");
    client.track("private");
    await client.flush();
    expect(
      [...storage.values()].some((raw) => raw.includes("private-id")),
    ).toBe(true);
    await client.revokeConsent();
    expect(
      [...storage.values()].some((raw) => raw.includes("private-id")),
    ).toBe(false);
    expect(listeners.size).toBe(0);
    offline = false;
    initialState = "active";
    client = createReactNativeClient(config);
    await client.flush();
    expect(delivered).toEqual(["app_opened", "good", "app_opened"]);
  } finally {
    initialState = "active";
    client.destroy();
    await server.stop(true);
  }
});
