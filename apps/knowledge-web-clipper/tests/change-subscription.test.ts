import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readEventStream, subscribeToChanges } from "../src/change-subscription.js";
import { DEFAULT_SETTINGS as settings } from "../src/settings.js";

const encoder = new TextEncoder();
const ready = { category: "bot", docId: "book", targetLang: "zh-cn", topics: ["annotations", "translations"] };
let stop: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  vi.stubGlobal("navigator", { onLine: true });
});
afterEach(() => { stop?.(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it("decodes split UTF-8, CR, CRLF, comments and multiline data", async () => {
  const bytes = encoder.encode(": heartbeat\r\nevent: ready\rdata: 中\r\ndata: 文\n\r\nevent: unfinished\n");
  const stream = new ReadableStream({ start(controller) {
    for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  } });
  const frame = vi.fn();
  await readEventStream(stream, frame, () => {});
  expect(frame.mock.calls).toEqual([["ready", "中\n文"]]);
});

function streamServer() {
  let out: ReadableStreamDefaultController<Uint8Array>;
  const fetch = vi.fn((_url: string, init: RequestInit) =>
    Promise.resolve(new Response(new ReadableStream({ start(controller) {
      out = controller;
      init.signal!.addEventListener("abort", () => controller.error(new Error("closed")), { once: true });
    } }), { headers: { "content-type": "text/event-stream" } })));
  vi.stubGlobal("fetch", fetch);
  return { fetch, send: (type: string, data: object) => out.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`)) };
}

it("coalesces writes during a slow read and retries a failed topic independently", async () => {
  const server = streamServer();
  let finish!: () => void;
  const translations = vi.fn().mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  const annotations = vi.fn().mockRejectedValueOnce(new Error("temporarily offline"));
  stop = subscribeToChanges({ settings, category: "bot", docId: "book", targetLang: "zh-CN", refresh: { annotations, translations } });
  const [url, init] = server.fetch.mock.calls[0];
  expect(new URL(url).searchParams.getAll("topic")).toEqual(["annotations", "translations"]);
  expect(init.headers).toMatchObject({ authorization: `Bearer ${settings.token}` });
  server.send("ready", ready);
  await vi.advanceTimersByTimeAsync(100);
  expect(annotations).toHaveBeenCalledTimes(1);
  expect(translations).toHaveBeenCalledTimes(1);
  for (let i = 0; i < 5; i++) server.send("translations.changed", ready);
  await vi.advanceTimersByTimeAsync(1100);
  expect(annotations).toHaveBeenCalledTimes(2);
  expect(translations).toHaveBeenCalledTimes(1);
  finish();
  await vi.advanceTimersByTimeAsync(100);
  expect(translations).toHaveBeenCalledTimes(2);
  server.send("translations.changed", { ...ready, targetLang: "ja" });
  server.send("annotations.changed", { ...ready, category: "default" });
  server.send("annotations.changed", { ...ready, docId: "other" });
  await vi.advanceTimersByTimeAsync(100);
  expect(annotations).toHaveBeenCalledTimes(2);
  expect(translations).toHaveBeenCalledTimes(2);
  // Two missed heartbeats plus the full jitter range of the first reconnect.
  await vi.advanceTimersByTimeAsync(42_000);
  expect(server.fetch).toHaveBeenCalledTimes(2);
  server.send("ready", { ...ready, topics: ["annotations"] });
  await vi.advanceTimersByTimeAsync(100);
  expect(annotations).toHaveBeenCalledTimes(3);
  expect(translations).toHaveBeenCalledTimes(2);
  expect(annotations.mock.calls[0][1].aborted).toBe(true);
});

it("rechecks legacy servers on return to the page and releases pending reads on suspension", async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 404 }));
  vi.stubGlobal("fetch", fetch);
  const annotations = vi.fn();
  stop = subscribeToChanges({ settings, category: "bot", refresh: { annotations } });
  await vi.advanceTimersByTimeAsync(100);
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(100);
  window.dispatchEvent(new Event("pagehide"));
  expect(annotations.mock.calls[1][1].aborted).toBe(true);
  window.dispatchEvent(new Event("pageshow"));
  await vi.advanceTimersByTimeAsync(100);
  expect(annotations).toHaveBeenCalledTimes(3);
  expect(fetch).toHaveBeenCalledTimes(1);
});
