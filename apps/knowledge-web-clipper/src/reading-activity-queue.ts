import type { ReadingActivityEvent } from "@uknowledge/knowledge-schema";
import { ApiRequestError, type KnowledgeApiClient } from "./api-client.js";
import { enqueueReadingActivity, readPendingActivity, settleReadingActivity } from "./reader-cache.js";

export class ReadingActivityQueue {
  private timer?: number;
  private sending = false;
  private sendAgain = false;
  private disposed = false;
  private needsCredentials = false;
  private retryMs = 0;

  constructor(
    private readonly scope: string,
    private readonly upload: KnowledgeApiClient["uploadReadingActivity"],
    private readonly onNotice: (message: string) => void
  ) {
    window.addEventListener("online", this.onOnline);
    this.schedule(0);
  }

  async record(event: ReadingActivityEvent): Promise<void> {
    try {
      await enqueueReadingActivity(this.scope, event);
      this.schedule(this.retryMs || 3000);
    } catch (error) {
      console.warn("[Reader] Could not save reading activity", error);
      this.onNotice("Reading activity could not be saved on this device.");
    }
  }

  dispose(): void {
    this.disposed = true;
    window.clearTimeout(this.timer);
    window.removeEventListener("online", this.onOnline);
  }

  private onOnline = (): void => {
    window.clearTimeout(this.timer);
    this.timer = undefined;
    this.retryMs = 0;
    this.schedule(0);
  };

  private schedule(ms: number): void {
    if (this.disposed || this.needsCredentials || this.timer !== undefined) return;
    this.timer = window.setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, ms);
  }

  private async flush(): Promise<void> {
    if (this.disposed || this.needsCredentials) return;
    if (this.sending) {
      this.sendAgain = true;
      return;
    }
    if (!navigator.onLine) return;
    this.sending = true;
    try {
      const send = () => this.sendBatch();
      const sent = navigator.locks
        ? await navigator.locks.request(`reader-activity:${this.scope}`, send)
        : await send();
      this.retryMs = 0;
      // Also recheck after a partial batch, since new records may have arrived
      // while that request was in flight.
      if (sent || this.sendAgain) this.schedule(300);
    } catch (error) {
      if (error instanceof ApiRequestError && (error.status === 401 || error.status === 403)) {
        this.needsCredentials = true;
        this.onNotice("Reading activity is queued. Check the library credentials to resume syncing.");
        return;
      }
      console.warn("[Reader] Reading activity upload pending", error);
      this.retryMs = this.retryMs ? Math.min(this.retryMs * 2, 60_000) : 2000;
      window.clearTimeout(this.timer);
      this.timer = undefined;
      this.schedule(this.retryMs);
    } finally {
      this.sending = false;
      this.sendAgain = false;
    }
  }

  private async sendBatch(): Promise<boolean> {
    if (this.disposed) return false;
    const events = await readPendingActivity(this.scope);
    if (!events.length || this.disposed) return false;
    const { results } = await this.upload(events);
    const byId = new Map(results.map((result) => [result.eventId, result]));
    if (events.some((event) => !byId.has(event.eventId))) throw new Error("Incomplete activity upload response.");
    const settled = events.map((event) => {
      const result = byId.get(event.eventId);
      if (result?.status === "rejected") return { event, reason: result.reason };
      if (result?.status !== "accepted" && result?.status !== "duplicate") {
        throw new Error("Invalid activity upload response.");
      }
      return { event };
    });
    await settleReadingActivity(this.scope, settled);
    if (settled.some(({ reason }) => reason)) this.onNotice("Some reading activity could not be synced.");
    return true;
  }
}
