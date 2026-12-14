import {
  annotationValue, describeChanges, sameDisplayValue,
  type DisplayChange, type DisplaySnapshot, type DisplayValue
} from "./sync-changes.js";
import type { Annotation } from "./types.js";

type Tone = "neutral" | "success" | "warning" | "danger";
type ToastAction = { label: string; onClick: () => void };
type LocalWrite = { expected?: DisplayValue; committed: boolean };
const BATCH_DELAY_MS = 650;
const MAX_BATCH_DELAY_MS = 2000;

export class PageFeedback {
  private readonly batch = new Map<string, DisplayChange>();
  private readonly onScreen = new Map<string, DisplayChange>();
  private readonly localWrites = new Map<string, Set<LocalWrite>>();
  private batchTimer?: number;
  private batchStartedAt = 0;
  private dismissTimer?: number;
  private showing: "sync" | "operation" | undefined;

  constructor(private output: HTMLElement) {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) this.clearSync();
    });
    window.addEventListener("pagehide", () => this.clearSync());
  }

  resetScope(): void {
    this.clearSync();
    this.localWrites.clear();
  }

  private clearSync(): void {
    window.clearTimeout(this.batchTimer);
    this.batchTimer = undefined;
    this.batch.clear();
    if (this.showing === "sync") this.hide();
  }

  // Register before issuing the request: its SSE echo can precede the HTTP response.
  // An annotation is an expected save, an ID is an expected deletion.
  async localWrite<T extends { saved?: boolean; deleted?: boolean }>(
    entries: readonly (Annotation | string)[], write: () => Promise<T>
  ): Promise<T> {
    const writes = entries.map(entry => {
      const key = "annotation:" + (typeof entry === "string" ? entry : entry.annotation_id);
      const intent = { expected: typeof entry === "string" ? undefined : annotationValue(entry), committed: false };
      const pending = this.localWrites.get(key) ?? new Set<LocalWrite>();
      pending.add(intent);
      this.localWrites.set(key, pending);
      return { key, intent };
    });
    try {
      const result = await write();
      for (const { intent } of writes) intent.committed = result.saved === true || result.deleted === true;
      return result;
    } finally {
      for (const { key, intent } of writes) {
        if (!intent.committed) this.forgetWrite(key, intent);
      }
    }
  }

  private forgetWrite(key: string, write: LocalWrite): void {
    const pending = this.localWrites.get(key);
    if (pending?.delete(write) && !pending.size) this.localWrites.delete(key);
  }

  private isLocalResult(key: string, next: DisplayValue | undefined, changed: boolean): boolean {
    const pending = this.localWrites.get(key);
    if (!pending) return false;
    let matched = false;
    for (const write of pending) {
      if (!sameDisplayValue(write.expected, next)) continue;
      if (changed || write.committed) this.forgetWrite(key, write);
      matched = true;
    }
    if (changed && !matched) {
      for (const write of pending) if (write.committed) this.forgetWrite(key, write);
    }
    return matched;
  }

  record(before: DisplaySnapshot, after: DisplaySnapshot): void {
    let changed = false;
    for (const key of new Set([...before.keys(), ...after.keys()])) {
      const previous = before.get(key);
      const next = after.get(key);
      const different = !sameDisplayValue(previous, next);
      if (this.isLocalResult(key, next, different) || !different) continue;
      if (document.hidden) continue;
      const pending = this.batch.get(key);
      const first = pending ? pending.before : previous;
      if (sameDisplayValue(first, next)) this.batch.delete(key);
      else this.batch.set(key, { before: first, after: next });
      changed = true;
    }
    if (changed) {
      const now = Date.now();
      if (this.batchTimer === undefined) this.batchStartedAt = now;
      window.clearTimeout(this.batchTimer);
      const remaining = Math.max(0, this.batchStartedAt + MAX_BATCH_DELAY_MS - now);
      this.batchTimer = window.setTimeout(() => this.flush(), Math.min(BATCH_DELAY_MS, remaining));
    }
  }

  private flush(): void {
    window.clearTimeout(this.batchTimer);
    this.batchTimer = undefined;
    if (document.hidden || this.showing === "operation" || !this.batch.size) return;
    // Keep one banner for a continuing burst. Count each record's latest change once.
    for (const [key, change] of this.batch) this.onScreen.set(key, change);
    this.batch.clear();
    this.render("sync", describeChanges(this.onScreen.values()), "success", 3000);
  }

  show(message: string, tone: Tone = "neutral", timeoutMs?: number | null, action?: ToastAction): void {
    this.onScreen.clear();
    const duration = timeoutMs === undefined ? (action || tone === "danger" ? 6000 : 3500) : timeoutMs;
    this.render("operation", message, tone, duration, action);
  }

  private render(source: "sync" | "operation", message: string, tone: Tone, duration: number | null, action?: ToastAction): void {
    window.clearTimeout(this.dismissTimer);
    this.showing = source;
    this.output.dataset.tone = tone;
    this.output.dataset.source = source;
    this.output.setAttribute("role", tone === "danger" ? "alert" : "status");
    this.output.setAttribute("aria-live", tone === "danger" ? "assertive" : "polite");
    this.output.hidden = false;
    this.output.textContent = message;
    if (action) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "page-toast-action";
      button.textContent = action.label;
      button.addEventListener("click", event => {
        event.stopPropagation();
        this.hide();
        action.onClick();
      });
      this.output.append(button);
      this.output.dataset.action = "true";
    } else {
      delete this.output.dataset.action;
    }
    if (duration !== null) this.dismissTimer = window.setTimeout(() => this.hide(), duration);
  }

  private hide(): void {
    window.clearTimeout(this.dismissTimer);
    if (this.showing === "sync" && this.batch.size && !document.hidden) {
      this.flush();
      return;
    }
    this.onScreen.clear();
    this.showing = undefined;
    this.output.hidden = true;
    if (this.batchTimer === undefined) this.flush();
  }
}
