import type { TranslationTaskState, TranslationTaskStatus } from "@uknowledge/knowledge-schema";
import type { ChatProvider } from "../ai/provider/index.js";
import { Semaphore } from "../ai/provider/semaphore.js";
import type { KnowledgeStore, TranslationPartInput, TranslationRecord } from "../store.js";
import type { TranslationPlanPart } from "./planner.js";
import { translationSystemPrompt, translationUserPrompt } from "./prompt.js";
import { parseTranslationOutput, TranslationParseError } from "./parse.js";
import { TranslationValidationError, validateTranslation } from "./validate.js";

const MAX_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 600;

export interface TranslationWorkItem {
  part: TranslationPartInput;
  plan: TranslationPlanPart;
}

export interface TranslationTaskInput {
  provider: ChatProvider;
  store: KnowledgeStore;
  translation: TranslationRecord;
  targetLang: string;
  sourceLang: string | null;
  items: TranslationWorkItem[];
  skipped: number;
  semaphore: Semaphore;
}

function abortError(): Error {
  const error = new Error("Translation task was cancelled");
  error.name = "AbortError";
  return error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (
    error.name === "AbortError" ||
    error.message.toLowerCase().includes("aborted")
  );
}

function isRetryableProviderError(error: unknown): boolean {
  if (!(error instanceof Error)) return true;
  const message = error.message.toLowerCase();
  if (message.includes("aborted")) return false;
  if (message.includes("fetch failed") || message.includes("timeout") || message.includes("timed out")) return true;
  const status = /\((\d{3})\)/u.exec(message)?.[1];
  if (status) {
    const code = Number(status);
    return code === 408 || code === 409 || code === 429 || code >= 500;
  }
  return false;
}

function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return "[provider_error] Translation request failed";
  if (error instanceof TranslationValidationError) return `[${error.code}] ${error.message}`;
  if (error instanceof TranslationParseError) return `[invalid_response] ${error.message}`;
  const message = error.message;
  const status = /\((\d{3})\)/u.exec(message)?.[1];
  if (status) {
    const code = Number(status);
    if (code === 401 || code === 403) return "[provider_unavailable] Provider rejected the API key";
    if (code === 404) return "[model_not_found] Provider or model was not found";
    if (code === 429) return "[rate_limited] Provider rate limit reached";
    if (code === 400 || code === 413 || code === 422) return "[context_length_exceeded] Provider rejected the request size or model input";
    if (code >= 500) return "[provider_unavailable] Provider is temporarily unavailable";
    return `[provider_error] Provider returned HTTP ${code}`;
  }
  const lower = message.toLowerCase();
  if (lower.includes("timeout") || lower.includes("timed out")) return "[provider_unavailable] Provider request timed out";
  if (lower.includes("fetch failed") || lower.includes("econnrefused")) return "[provider_unavailable] Provider is unreachable";
  if (lower.includes("empty response")) return "[invalid_response] Provider returned an empty response";
  // Validation and parse messages are generated locally; never persist arbitrary provider bodies.
  return `[provider_error] ${message.replace(/\s+/gu, " ").slice(0, 160)}`;
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class TranslationTask {
  readonly taskId: string;
  readonly docId: string;
  readonly targetLang: string;
  readonly planHash: string;
  status: TranslationTaskStatus = "running";

  private readonly provider: ChatProvider;
  private readonly store: KnowledgeStore;
  private readonly translation: TranslationRecord;
  private readonly sourceLang: string | null;
  private readonly semaphore: Semaphore;
  private readonly queue: TranslationWorkItem[];
  private readonly total: number;
  private skipped: number;
  private completed = 0;
  private failed = 0;
  private currentPartIndex: number | null = null;
  private currentSectionId: string | null = null;
  private readonly abortController = new AbortController();
  private running = false;
  private replacedTaskId: string | null = null;
  private finished = false;

  constructor(input: TranslationTaskInput, taskId: string) {
    this.taskId = taskId;
    this.provider = input.provider;
    this.store = input.store;
    this.translation = input.translation;
    this.docId = input.translation.doc_id;
    this.targetLang = input.targetLang;
    this.sourceLang = input.sourceLang;
    this.semaphore = input.semaphore;
    this.planHash = input.translation.plan_hash;
    this.queue = [...input.items];
    this.skipped = input.skipped;
    this.total = input.skipped + input.items.length;
  }

  setReplacedTask(taskId: string | null): void {
    this.replacedTaskId = taskId;
  }

  toState(): TranslationTaskState {
    return {
      task_id: this.taskId,
      kind: "translation",
      doc_id: this.docId,
      target_lang: this.targetLang,
      status: this.status,
      total: this.total,
      skipped: this.skipped,
      completed: this.completed,
      failed: this.failed,
      current_part_index: this.currentPartIndex,
      current_section_id: this.currentSectionId,
      plan_hash: this.planHash,
      replaced: this.replacedTaskId,
    };
  }

  start(): void {
    void this.run().catch(() => undefined);
  }

  pause(): void {
    if (this.status === "running") this.status = "paused";
  }

  resume(): void {
    if (this.status !== "paused") return;
    this.status = "running";
    this.finished = false;
    this.start();
  }

  cancel(): void {
    if (this.status === "cancelled") return;
    if (this.finished) {
      this.status = "cancelled";
      void this.store.updateTranslationAggregate(this.translation.translation_id, { status: "cancelled" });
      return;
    }
    this.status = "cancelling";
    this.abortController.abort();
  }

  private isCancelling(): boolean {
    return this.status === "cancelling" || this.status === "cancelled";
  }

  private async run(): Promise<void> {
    if (this.running || this.finished) return;
    this.running = true;
    if (this.status !== "paused") this.status = "running";
    await this.store.updateTranslationAggregate(this.translation.translation_id, { status: "running" });

    try {
      while (true) {
        if (this.isCancelling()) break;
        if (this.status === "paused") break;
        const item = this.queue.shift();
        if (!item) break;
        await this.runItem(item);
      }
    } finally {
      this.running = false;
      this.currentPartIndex = null;
      this.currentSectionId = null;
      await this.finalize();
    }
  }

  private async runItem(item: TranslationWorkItem): Promise<void> {
    this.currentPartIndex = item.plan.partIndex;
    this.currentSectionId = item.plan.endSectionId;
    const runningPart: TranslationPartInput = {
      ...item.part,
      status: "running",
      attempts: 0,
      error: null,
    };
    await this.store.saveTranslationPart(runningPart);

    let lastError: unknown;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      if (this.isCancelling()) break;
      try {
        const content = await this.generate(item, attempt);
        await this.store.saveTranslationPart({
          ...item.part,
          status: "done",
          origin: item.part.origin ?? "ai",
          attempts: attempt + 1,
          error: null,
          content,
        });
        this.completed += 1;
        return;
      } catch (error) {
        lastError = error;
        if (this.isCancelling() || isAbortError(error)) {
          await this.store.saveTranslationPart({
            ...item.part,
            status: "pending",
            attempts: attempt,
            error: null,
            content: item.part.content,
          });
          return;
        }
        if (attempt < MAX_ATTEMPTS - 1) {
          const delay = isRetryableProviderError(error) ? RETRY_BASE_DELAY_MS * 2 ** attempt : 0;
          if (delay > 0) {
            try {
              await wait(delay, this.abortController.signal);
            } catch {
              break;
            }
          }
        }
      }
    }

    if (this.isCancelling()) {
      await this.store.saveTranslationPart({
        ...item.part,
        status: "pending",
        attempts: MAX_ATTEMPTS,
        error: null,
        content: item.part.content,
      });
      return;
    }
    if (lastError != null) {
      await this.store.saveTranslationPart({
        ...item.part,
        status: "failed",
        attempts: MAX_ATTEMPTS,
        error: errorMessage(lastError),
        content: null,
      });
      this.failed += 1;
    }
  }

  private async generate(item: TranslationWorkItem, attempt: number): Promise<NonNullable<TranslationPartInput["content"]>> {
    const baseTokens = Math.min(Math.max(Math.ceil(item.plan.sourceChars * 0.7), 512), 4_096);
    const maxTokens = Math.min(Math.round(baseTokens * (attempt >= 1 ? 1.6 : 1)), 8_192);
    const response = await this.semaphore.run(() => this.provider.chat({
      system: translationSystemPrompt(this.targetLang, {
        sourceLang: this.sourceLang,
        headingPath: item.plan.headingPath,
      }),
      user: translationUserPrompt({
        sourceText: item.plan.sourceText,
        retry: attempt > 0,
      }),
      temperature: attempt >= 2 ? 0.1 : 0.2,
      maxTokens,
      signal: this.abortController.signal,
    }));
    const parsed = parseTranslationOutput(response.text);
    validateTranslation({
      sourceText: item.plan.sourceText,
      content: parsed.content,
      targetLang: this.targetLang,
      finishReason: response.finishReason,
    });
    return parsed.content;
  }

  private async finalize(): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    const counts = await this.store.translationPartCounts(this.translation.translation_id);

    if (this.status === "cancelling") {
      this.status = "cancelled";
      await this.store.updateTranslationAggregate(this.translation.translation_id, { status: "cancelled" });
      return;
    }
    if (this.status === "paused") {
      await this.store.updateTranslationAggregate(this.translation.translation_id, {
        status: counts.done > 0 ? "partial" : "planned",
      });
      return;
    }

    if (counts.pending > 0 || counts.running > 0) {
      this.status = this.failed > 0 || counts.failed > 0 ? "partial" : "done";
      await this.store.updateTranslationAggregate(this.translation.translation_id, {
        status: counts.done > 0 ? "partial" : "planned",
      });
      return;
    }
    if (counts.failed > 0) {
      this.status = counts.done > 0 ? "partial" : "failed";
      await this.store.updateTranslationAggregate(this.translation.translation_id, {
        status: counts.done > 0 ? "partial" : "failed",
        error: `${counts.failed} translation part(s) failed`,
      });
      return;
    }
    this.status = "done";
    await this.store.updateTranslationAggregate(this.translation.translation_id, {
      status: "done",
      error: null,
    });
  }
}

export class TranslationTaskManager {
  private readonly tasks = new Map<string, TranslationTask>();
  private readonly tasksByKey = new Map<string, TranslationTask>();

  create(input: TranslationTaskInput, taskId: string): { task: TranslationTask; replaced: string | null } {
    const key = `${input.translation.doc_id}|${input.targetLang}`;
    const existing = this.tasksByKey.get(key);
    let replaced: string | null = null;
    if (existing && existing.status !== "done" && existing.status !== "failed" && existing.status !== "cancelled") {
      replaced = existing.taskId;
      existing.cancel();
    }
    const task = new TranslationTask(input, taskId);
    task.setReplacedTask(replaced);
    this.tasks.set(taskId, task);
    this.tasksByKey.set(key, task);
    return { task, replaced };
  }

  getTask(taskId: string): TranslationTask | undefined {
    return this.tasks.get(taskId);
  }

  getTaskForDocument(docId: string, targetLang: string): TranslationTask | undefined {
    return this.tasksByKey.get(`${docId}|${targetLang}`);
  }

  pause(taskId: string): TranslationTask | undefined {
    const task = this.tasks.get(taskId);
    task?.pause();
    return task;
  }

  resume(taskId: string): TranslationTask | undefined {
    const task = this.tasks.get(taskId);
    task?.resume();
    return task;
  }

  cancel(taskId: string): TranslationTask | undefined {
    const task = this.tasks.get(taskId);
    task?.cancel();
    return task;
  }
}
