import { parseHTML } from "linkedom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PageFeedback } from "../src/page-feedback.js";
import { annotationSnapshot } from "../src/sync-changes.js";
import type { NoteAnnotation, TodoAnnotation } from "../src/types.js";

let feedback: PageFeedback;
let output: HTMLElement;

beforeEach(() => {
  vi.useFakeTimers();
  const { document } = parseHTML('<html><body><div id="toast" hidden></div></body></html>');
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { setTimeout, clearTimeout }));
  output = document.getElementById("toast")!;
  feedback = new PageFeedback(output);
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

function todo(id: string): TodoAnnotation {
  return { type: "todo", annotation_id: id, doc_id: "book", section_id: id,
    status: "open", note: "Draft", created_at: "2026-12-14", updated_at: "2026-12-14" };
}
function note(a: TodoAnnotation): NoteAnnotation {
  return { ...a, type: "note", note: "Finished" };
}
function setHidden(hidden: boolean): void {
  Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
  document.dispatchEvent(new document.defaultView!.Event("visibilitychange"));
}

it("counts distinct Todo conversions across reads, including an edit to a just-converted note", () => {
  const todos = ["1", "2", "3", "4", "5"].map(todo);
  let before = annotationSnapshot(todos);
  for (let i = 0; i < todos.length; i++) {
    const after = annotationSnapshot(todos.map((a, index) => index <= i ? note(a) : a));
    feedback.record(before, after);
    vi.advanceTimersByTime(200);
    before = after;
  }
  feedback.record(before, annotationSnapshot(todos.map(a => ({ ...note(a), note: "Edited again" }))));
  expect(output.hidden).toBe(true);
  vi.advanceTimersByTime(650);
  expect(output.textContent).toBe("5 条 Todo 已转为 Note");
  vi.advanceTimersByTime(3000);
  expect(output.hidden).toBe(true);
});

it("keeps a concurrent remote conversion when the local save echo beats its response", async () => {
  const a = todo("a"), b = todo("b");
  let finish!: (result: { saved: boolean }) => void;
  const request = feedback.localWrite([note(a)], () => new Promise<{ saved: boolean }>(resolve => { finish = resolve; }));
  feedback.record(annotationSnapshot([a, b]), annotationSnapshot([{ ...note(a), updated_at: "server-time" }, note(b)]));
  finish({ saved: true });
  await request;
  vi.advanceTimersByTime(650);
  expect(output.textContent).toBe("1 条 Todo 已转为 Note");
});

it("updates the same visible count during a continuous stream and dismisses it after the last batch", () => {
  for (let i = 0; i < 12; i++) {
    const a = todo(String(i));
    feedback.record(annotationSnapshot([a]), annotationSnapshot([note(a)]));
    vi.advanceTimersByTime(250);
    if (i === 7) expect(output.textContent).toBe("8 条 Todo 已转为 Note");
  }
  vi.advanceTimersByTime(650);
  expect(output.hidden).toBe(false);
  expect(output.textContent).toBe("12 条 Todo 已转为 Note");
  vi.advanceTimersByTime(3000);
  expect(output.hidden).toBe(true);
});

it("compares the actual result after a rejected write and ignores timestamp-only changes", async () => {
  const a = todo("a");
  await expect(feedback.localWrite([note(a)], async () => { throw new Error("conflict"); })).rejects.toThrow("conflict");
  feedback.record(annotationSnapshot([a]), annotationSnapshot([{ ...a, updated_at: "new time" }]));
  vi.advanceTimersByTime(800);
  expect(output.hidden).toBe(true);
  feedback.record(annotationSnapshot([a]), annotationSnapshot([note(a)]));
  vi.advanceTimersByTime(800);
  expect(output.textContent).toBe("1 条 Todo 已转为 Note");
});

it("retains the first local edit when a rapid second edit to the same ID is rejected", async () => {
  const original = todo("a"), done: TodoAnnotation = { ...original, status: "done" };
  let finish!: (result: { saved: boolean }) => void;
  const first = feedback.localWrite([done], () => new Promise<{ saved: boolean }>(resolve => { finish = resolve; }));
  await feedback.localWrite([original], async () => ({ saved: false }));
  feedback.record(annotationSnapshot([original]), annotationSnapshot([done]));
  finish({ saved: true });
  await first;
  vi.advanceTimersByTime(800);
  expect(output.hidden).toBe(true);
});

it("preserves Undo for its full duration and then shows the pending changes", () => {
  const a = todo("a");
  feedback.show("Deleted", "neutral", 6000, { label: "Undo", onClick: vi.fn() });
  feedback.record(annotationSnapshot([a]), annotationSnapshot([]));
  vi.advanceTimersByTime(5999);
  expect(output.querySelector("button")?.textContent).toBe("Undo");
  vi.advanceTimersByTime(1);
  expect(output.textContent).toBe("已移除 1 条标注");
  vi.advanceTimersByTime(3000);
  expect(output.hidden).toBe(true);
});

it("drops pending and background feedback on tab hide and discards an old document's batch", () => {
  const a = todo("a");
  feedback.record(annotationSnapshot([a]), annotationSnapshot([note(a)]));
  setHidden(true);
  feedback.record(annotationSnapshot([note(a)]), new Map());
  setHidden(false);
  vi.advanceTimersByTime(1000);
  expect(output.hidden).toBe(true);
  feedback.record(new Map(), annotationSnapshot([a]));
  feedback.resetScope();
  vi.advanceTimersByTime(1000);
  expect(output.hidden).toBe(true);
});
