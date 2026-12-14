import type { ExtensionSettings } from "./types.js";

type Topic = "annotations" | "translations";
type Refresh = (docIds: ReadonlySet<string> | null, signal: AbortSignal) => Promise<void>;
interface SubscriptionOptions {
  settings: ExtensionSettings;
  category: string;
  docId?: string;
  targetLang?: string;
  refresh: Partial<Record<Topic, Refresh>>;
  onReady?: (topics: ReadonlySet<Topic>) => void;
}

// A null document set invalidates the entire subscription scope (including ready).
class TopicRefresh {
  private pending = new Set<string>();
  private all = false;
  private running = false;
  private timer?: number;
  private delay = 1000;

  constructor(private refresh: Refresh, private signal: AbortSignal) {
    signal.addEventListener("abort", () => clearTimeout(this.timer), { once: true });
  }

  invalidate(docId: string | null): void {
    if (docId === null) this.all = true;
    else this.pending.add(docId);
    this.schedule(80);
  }

  private schedule(ms: number): void {
    if (this.signal.aborted || this.running || this.timer !== undefined) return;
    this.timer = globalThis.setTimeout(() => void this.run(), ms);
  }

  private async run(): Promise<void> {
    this.timer = undefined;
    this.running = true;
    const docs = this.all ? null : this.pending;
    this.pending = new Set();
    this.all = false;
    let wait = 80;
    try {
      await this.refresh(docs, this.signal);
      this.delay = 1000;
    } catch {
      this.all = true;
      wait = this.delay;
      this.delay = Math.min(30_000, this.delay * 2);
    } finally {
      this.running = false;
      if (this.all || this.pending.size) this.schedule(wait);
    }
  }
}

// The extension ships native ES modules. Decode UTF-8 before handling SSE lines,
// including CRLF split across two network chunks and multiline data fields.
export async function readEventStream(
  body: ReadableStream<Uint8Array>,
  onFrame: (event: string, data: string) => void,
  onActivity: () => void
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let line = "";
  let afterCR = false;
  let event = "";
  let data: string[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      onActivity();
      const chunk = decoder.decode(value, { stream: true });
      for (const char of chunk) {
        if (afterCR && char === "\n") { afterCR = false; continue; }
        afterCR = char === "\r";
        if (!afterCR && char !== "\n") { line += char; continue; }
        if (!line) {
          if (data.length) onFrame(event, data.join("\n"));
          event = "";
          data = [];
        } else {
          const colon = line.indexOf(":");
          const field = colon < 0 ? line : line.slice(0, colon);
          const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
          if (field === "event") event = value;
          if (field === "data") data.push(value);
          line = "";
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export function subscribeToChanges(options: SubscriptionOptions): () => void {
  const { settings, category, docId, refresh } = options;
  const targetLang = options.targetLang?.toLowerCase();
  const topics = Object.keys(refresh) as Topic[];
  const params = new URLSearchParams({ category });
  for (const topic of topics) params.append("topic", topic);
  if (docId) params.set("docId", docId);
  if (targetLang) params.set("target_lang", targetLang);
  const url = `${settings.serverUrl.replace(/\/+$/, "")}/api/events?${params}`;
  const lifetime = new AbortController();
  let active: AbortController | undefined;
  let reconnect: number | undefined;
  let delay = 1000;
  let mode: "stream" | "legacy" | "rejected" = "stream";
  let suspended = false;
  let queues = new Map<Topic, TopicRefresh>();

  function disconnect(): void {
    clearTimeout(reconnect);
    active?.abort();
    active = undefined;
    queues.clear();
  }

  async function connect(): Promise<void> {
    if (lifetime.signal.aborted || suspended || !navigator.onLine || active || mode === "rejected") return;
    const session = new AbortController();
    active = session;
    queues = new Map(topics.map(topic => [topic, new TopicRefresh(refresh[topic]!, session.signal)]));
    if (mode === "legacy") {
      for (const queue of queues.values()) queue.invalidate(null);
      return;
    }
    const transport = new AbortController();
    session.signal.addEventListener("abort", () => transport.abort(), { once: true });
    let timeout = globalThis.setTimeout(() => transport.abort(), settings.requestTimeoutMs);
    function armTimeout(ms: number): void {
      clearTimeout(timeout);
      timeout = globalThis.setTimeout(() => transport.abort(), ms);
    }
    const accepted = new Set<Topic>();
    try {
      const response = await fetch(url, {
        headers: { authorization: `Bearer ${settings.token}`, accept: "text/event-stream" },
        cache: "no-store", signal: transport.signal
      });
      if (session.signal.aborted) return;
      if (response.status === 404) {
        mode = "legacy";
        for (const queue of queues.values()) queue.invalidate(null);
        return;
      }
      if ([400, 401, 403, 409].includes(response.status)) { mode = "rejected"; return; }
      if (!response.ok || !response.body || !response.headers.get("content-type")?.includes("text/event-stream")) return;
      await readEventStream(response.body, (event, raw) => {
        if (session.signal.aborted) return;
        const frame = JSON.parse(raw);
        if (frame.category !== category) return;
        if (event === "ready") {
          if (frame.docId !== (docId ?? null) || !Array.isArray(frame.topics)) return;
          for (const topic of topics) {
            if (!frame.topics.includes(topic) || (topic === "translations" && frame.targetLang !== targetLang)) continue;
            accepted.add(topic);
            queues.get(topic)!.invalidate(null);
          }
          options.onReady?.(accepted);
          delay = 1000;
          armTimeout(40_000);
          return;
        }
        if (frame.docId !== null && (typeof frame.docId !== "string" || (docId && frame.docId !== docId))) return;
        if (event === "annotations.changed" && accepted.has("annotations")) {
          queues.get("annotations")!.invalidate(frame.docId);
        } else if (event === "translations.changed" && accepted.has("translations") &&
                   (frame.targetLang === null || frame.targetLang === targetLang)) {
          queues.get("translations")!.invalidate(frame.docId);
        }
      }, () => { if (accepted.size) armTimeout(40_000); });
    } catch {
      // A subsequent ready frame reconciles changes made during the outage.
    } finally {
      clearTimeout(timeout);
      transport.abort();
      if (active === session && mode === "stream") {
        disconnect();
        const wait = Math.min(30_000, delay * (0.8 + Math.random() * 0.4));
        reconnect = globalThis.setTimeout(() => void connect(), wait);
        delay = Math.min(30_000, delay * 2);
      }
    }
  }

  const listeners = { signal: lifetime.signal };
  const pause = (): void => { suspended = true; disconnect(); };
  const resume = (): void => { suspended = false; void connect(); };
  window.addEventListener("pagehide", pause, listeners);
  document.addEventListener("freeze", pause, listeners);
  window.addEventListener("pageshow", resume, listeners);
  document.addEventListener("resume", resume, listeners);
  window.addEventListener("offline", disconnect, listeners);
  window.addEventListener("online", () => { clearTimeout(reconnect); void connect(); }, listeners);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible" || suspended) return;
    if (mode === "legacy") for (const queue of queues.values()) queue.invalidate(null);
    if (!active) { clearTimeout(reconnect); void connect(); }
  }, listeners);
  void connect();
  return () => { lifetime.abort(); disconnect(); };
}
