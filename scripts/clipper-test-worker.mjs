import { setTimeout as delay } from "node:timers/promises";

export async function waitForClipperWorker(context) {
  // A headed Chromium profile can start built-in extensions before the unpacked clipper.
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    for (const worker of context.serviceWorkers()) {
      if (!worker.url().startsWith("chrome-extension://")) continue;
      const name = await worker.evaluate(() => chrome.runtime.getManifest().name).catch(() => undefined);
      if (name === "Knowledge Web Clipper") return worker;
    }
    await delay(100);
  }
  throw new Error("Knowledge Web Clipper service worker did not start");
}
