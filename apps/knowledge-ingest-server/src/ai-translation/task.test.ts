import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KnowledgeStore, type TranslationPartInput } from "../store.js";
import { FakeChatProvider } from "../ai/provider/fake.js";
import type { ChatProvider } from "../ai/provider/index.js";
import { TranslationTask } from "./task.js";
import { Semaphore } from "../ai/provider/semaphore.js";
import type { TranslationPlanPart } from "./planner.js";

const SOURCE_TEXT = "This source paragraph explains retrieval and reranking in enough detail to validate a translation. ".repeat(2);
const TRANSLATED_TEXT = "这段源文说明了检索与重排，并提供了足够多的中文内容用于校验翻译长度和语言比例。".repeat(2);

function planPart(index: number): TranslationPlanPart {
  return {
    partIndex: index,
    scopeSectionId: "s-h",
    headingPath: ["Heading"],
    startSectionId: `s-p${index}`,
    endSectionId: `s-p${index}`,
    startSectionIndex: index,
    endSectionIndex: index,
    sectionIds: [`s-p${index}`],
    sourceText: SOURCE_TEXT,
    sourceHash: `hash-${index}`,
    sourceChars: SOURCE_TEXT.length,
    hardBreakBefore: false
  };
}

function partInput(index: number): TranslationPartInput {
  return {
    partId: `tp-${index}`,
    translationId: "tr-task",
    docId: "doc-task",
    targetLang: "zh-cn",
    partIndex: index,
    scopeSectionId: "s-h",
    startSectionId: `s-p${index}`,
    endSectionId: `s-p${index}`,
    startSectionIndex: index,
    endSectionIndex: index,
    sectionIds: [`s-p${index}`],
    sourceHash: `hash-${index}`,
    sourceChars: SOURCE_TEXT.length,
    sourceLang: "en",
    content: null,
    status: "pending",
    origin: "ai"
  };
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for translation task state");
}

describe("TranslationTask", () => {
  let storeRoot: string;
  let store: KnowledgeStore;

  beforeEach(async () => {
    storeRoot = await mkdtemp(join(tmpdir(), "translation-task-test-"));
    store = new KnowledgeStore(storeRoot);
    await store.ensure();
    await store.upsertTranslation({
      translationId: "tr-task",
      docId: "doc-task",
      itemId: "item-task",
      targetLang: "zh-cn",
      sourceLang: "en",
      model: "fake-model",
      promptVersion: "tr-v2",
      planHash: "plan-task",
      unitCount: 1,
      status: "planned"
    });
  });

  afterEach(async () => {
    await store.close();
    await rm(storeRoot, { recursive: true, force: true });
  });

  it("persists done parts and finishes the translation", async () => {
    await store.replaceTranslationParts("tr-task", [partInput(0)]);
    const provider = new FakeChatProvider({ model: "fake-model", text: TRANSLATED_TEXT });
    const task = new TranslationTask({
      provider,
      store,
      translation: (await store.loadTranslation("doc-task", "zh-cn"))!,
      targetLang: "zh-CN",
      sourceLang: "en",
      items: [{ part: partInput(0), plan: planPart(0) }],
      skipped: 0,
      semaphore: new Semaphore(1)
    }, "task-1");

    task.start();
    await waitUntil(() => task.status === "done");

    const parts = await store.loadTranslationParts("doc-task", "zh-cn");
    expect(parts[0]).toMatchObject({ status: "done", attempts: 1 });
    expect(parts[0].content).toContain("中文内容");
    expect(await store.loadTranslation("doc-task", "zh-cn")).toMatchObject({ status: "done" });
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0].maxTokens).toBeGreaterThan(0);
  });

  it("retries a failed validation and records a failed part after exhausting attempts", async () => {
    await store.replaceTranslationParts("tr-task", [partInput(0)]);
    let attempt = 0;
    const retrying = new FakeChatProvider({
      model: "fake-model",
      text: () => {
        attempt += 1;
        return attempt === 1 ? "短。" : TRANSLATED_TEXT;
      }
    });
    const retryTask = new TranslationTask({
      provider: retrying,
      store,
      translation: (await store.loadTranslation("doc-task", "zh-cn"))!,
      targetLang: "zh-CN",
      sourceLang: "en",
      items: [{ part: partInput(0), plan: planPart(0) }],
      skipped: 0,
      semaphore: new Semaphore(1)
    }, "task-retry");
    retryTask.start();
    await waitUntil(() => retryTask.status === "done");
    expect(attempt).toBe(2);
    expect((await store.loadTranslationParts("doc-task", "zh-cn"))[0]).toMatchObject({ status: "done", attempts: 2 });

    await store.saveTranslationPart({ ...partInput(0), status: "pending", content: null });
    const failing = new FakeChatProvider({ model: "fake-model", text: "短。" });
    const failingTask = new TranslationTask({
      provider: failing,
      store,
      translation: (await store.loadTranslation("doc-task", "zh-cn"))!,
      targetLang: "zh-CN",
      sourceLang: "en",
      items: [{ part: partInput(0), plan: planPart(0) }],
      skipped: 0,
      semaphore: new Semaphore(1)
    }, "task-fail");
    failingTask.start();
    await waitUntil(() => failingTask.status === "failed");
    expect((await store.loadTranslationParts("doc-task", "zh-cn"))[0]).toMatchObject({ status: "failed", attempts: 3 });
    expect(failing.calls).toHaveLength(3);
  });

  it("pauses and resumes without losing queued parts", async () => {
    await store.replaceTranslationParts("tr-task", [partInput(0), partInput(1)]);
    const provider = new FakeChatProvider({ model: "fake-model", text: TRANSLATED_TEXT });
    const task = new TranslationTask({
      provider,
      store,
      translation: (await store.loadTranslation("doc-task", "zh-cn"))!,
      targetLang: "zh-CN",
      sourceLang: "en",
      items: [
        { part: partInput(0), plan: planPart(0) },
        { part: partInput(1), plan: planPart(1) }
      ],
      skipped: 0,
      semaphore: new Semaphore(1)
    }, "task-pause");

    task.pause();
    task.start();
    await waitUntil(() => task.status === "paused");
    expect(task.toState()).toMatchObject({ completed: 0, total: 2 });

    task.resume();
    await waitUntil(() => task.status === "done");
    expect(task.toState()).toMatchObject({ completed: 2, total: 2 });
  });

  it("aborts the in-flight request and returns the part to pending on cancel", async () => {
    await store.replaceTranslationParts("tr-task", [partInput(0)]);
    const provider: ChatProvider = {
      name: "slow",
      model: "fake-model",
      async chat(request) {
        return await new Promise((_resolve, reject) => {
          request.signal?.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          }, { once: true });
        });
      }
    };
    const task = new TranslationTask({
      provider,
      store,
      translation: (await store.loadTranslation("doc-task", "zh-cn"))!,
      targetLang: "zh-CN",
      sourceLang: "en",
      items: [{ part: partInput(0), plan: planPart(0) }],
      skipped: 0,
      semaphore: new Semaphore(1)
    }, "task-cancel");

    task.start();
    await waitUntil(async () => (await store.loadTranslationParts("doc-task", "zh-cn"))[0]?.status === "running");
    task.cancel();
    await waitUntil(() => task.status === "cancelled");
    expect((await store.loadTranslationParts("doc-task", "zh-cn"))[0]).toMatchObject({ status: "pending" });
    expect(await store.loadTranslation("doc-task", "zh-cn")).toMatchObject({ status: "cancelled" });
  });
});
