// E2E-only clock injection runs in the real Bun backend/export workers, leaving
// SSR and the S3 service on wall time. No production clock hooks are required.
import { readFileSync } from "node:fs";
import { isMainThread } from "node:worker_threads";
import { z } from "zod";
const path = z.string().parse(process.env.ANALYTICS_TEST_CLOCK);
const now = () =>
  Date.parse(z.iso.datetime().parse(readFileSync(path, "utf8").trim()));
if (!isMainThread) {
  globalThis.Date = new Proxy(Date, {
    construct(target, args: unknown[], newTarget) {
      return Reflect.construct(target, args.length ? args : [now()], newTarget);
    },
  });
  Date.now = now;
}
// Apply the same clock before each backend and export worker starts.
globalThis.Worker = class extends Worker {
  constructor(...args: ConstructorParameters<typeof Worker>) {
    const [entry, options] = args;
    super(entry, { ...options, preload: import.meta.path });
  }
};
