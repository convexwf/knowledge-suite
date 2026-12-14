import { createKnowledgeApiClient } from "./api-client.js";
import {
  annotationKind,
  annotationKindIcon,
  annotationKindLabel,
  annotationNoteText,
  annotationTextRef,
  annotationTodoDone
} from "./annotation-utils.js";
import { subscribeToChanges } from "./change-subscription.js";
import { PageFeedback } from "./page-feedback.js";
import { hasServerProfileChange } from "./server-profiles.js";
import { getSettings } from "./settings.js";
import { annotationSnapshot, overviewSnapshot } from "./sync-changes.js";
import { openKnowledgePage } from "./tabs.js";
import { bindThemeModePreference } from "./theme.js";
import type { Annotation, AnnotationItemSummary, AnnotationType } from "./types.js";

const settings = await getSettings();
bindThemeModePreference(settings.themeMode);
const query = new URLSearchParams(globalThis.location.search);
const category = query.get("category") || "default";
const client = createKnowledgeApiClient(settings, category);
const initialItemId = query.get("itemId") || undefined;

const backBtn = mustGet<HTMLButtonElement>("back-to-items");
const navList = mustGet<HTMLElement>("anno-nav-list");
const detailEl = mustGet<HTMLElement>("anno-detail");
const docCountEl = mustGet<HTMLElement>("anno-doc-count");
const totalCountEl = mustGet<HTMLElement>("anno-total-count");
const feedback = new PageFeedback(mustGet<HTMLElement>("annotations-toast"));

let items: AnnotationItemSummary[] = [];
let currentItemId: string | null = null;
let currentAnnotations: Annotation[] = [];
let currentFilter: AnnotationType | "all" = "all";

let indexSequence = 0;
let detailSequence = 0;
let hasIndex = false;
let hasDetail = false;
let initialSelection = true;
const page = new AbortController();

backBtn.addEventListener("click", () => {
  void openKnowledgePage(category === "default" ? "items.html" : `items.html?category=${encodeURIComponent(category)}`);
});

const unsubscribe = subscribeToChanges({ settings, category, refresh: { annotations: loadDocs } });
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !hasServerProfileChange(changes)) return;
  page.abort();
  unsubscribe();
  globalThis.location.reload();
});
await loadDocs(null, page.signal).catch(error => {
  if (!items.length && !page.signal.aborted) navList.textContent = error instanceof Error ? error.message : "Failed to load";
});

async function loadDocs(docIds: ReadonlySet<string> | null, signal: AbortSignal): Promise<void> {
  const sequence = ++indexSequence;
  const result = await client.listAnnotationItems(signal);
  if (signal.aborted || sequence !== indexSequence) return;
  const previousItems = items;
  const previousSelection = currentItemId;
  items = result.items;
  const selected = items.find(item => item.itemId === currentItemId);
  renderNavStats();
  if (!selected) {
    const previous = currentAnnotations;
    currentItemId = null;
    currentAnnotations = [];
    ++detailSequence;
    if (initialSelection && items.length) {
      initialSelection = false;
      currentItemId = (items.find(item => item.itemId === initialItemId) ?? items[0]).itemId;
    }
    renderDetail();
    if (hasDetail) feedback.record(annotationSnapshot(previous), new Map());
    hasDetail = false;
  }
  renderNav();
  if (hasIndex) feedback.record(overviewSnapshot(previousItems, previousSelection), overviewSnapshot(items, previousSelection));
  hasIndex = true;
  if (currentItemId && (!selected || !docIds || docIds.has(selected.docId))) {
    await loadDetail(currentItemId, signal);
  }
}

function renderNav(): void {
  navList.replaceChildren();
  for (const entry of items) {
    const node = document.createElement("div");
    node.className = "anno-nav-item" + (entry.itemId === currentItemId ? " active" : "");
    node.dataset.itemId = entry.itemId;
    const typeSummary = summarizeTypes(entry.types);
    node.innerHTML = `
      <div class="anno-nav-item-copy">
        <span class="anno-nav-item-title">${escapeHtml(entry.displayTitle ?? entry.title ?? entry.itemId.slice(0, 8) + "...")}</span>
        <span class="anno-nav-item-subtitle">${escapeHtml(typeSummary || "No typed annotations yet")}</span>
      </div>
      <span class="anno-nav-item-count">${entry.count}</span>
    `;
    node.addEventListener("click", () => void selectItem(entry.itemId));
    navList.append(node);
  }
}

async function selectItem(itemId: string): Promise<void> {
  if (itemId !== currentItemId) {
    feedback.resetScope();
    hasDetail = false;
    currentItemId = itemId;
    currentAnnotations = [];
    currentFilter = "all";
    renderDetail();
    renderNav();
  }
  try {
    await loadDetail(itemId, page.signal);
  } catch (error) {
    if (currentItemId === itemId && !page.signal.aborted) detailEl.textContent = String(error);
  }
}

async function loadDetail(itemId: string, signal: AbortSignal): Promise<void> {
  const sequence = ++detailSequence;
  const result = await client.itemAnnotations(itemId, signal);
  if (signal.aborted || sequence !== detailSequence || currentItemId !== itemId) return;
  const previous = currentAnnotations;
  currentAnnotations = result.annotations;
  renderDetail();
  if (hasDetail) feedback.record(annotationSnapshot(previous), annotationSnapshot(currentAnnotations));
  hasDetail = true;
}

function renderDetail(): void {
  const item = items.find((entry) => entry.itemId === currentItemId);
  if (!item || !currentItemId) {
    detailEl.innerHTML = `<div class="anno-detail-empty">Select a document to view annotations.</div>`;
    return;
  }

  const title = item.displayTitle ?? item.title ?? currentItemId.slice(0, 8) + "...";
  const docLabel = item.docId.slice(0, 8);

  detailEl.innerHTML = `
    <div class="anno-detail-header">
      <div class="anno-detail-kicker">Annotation Index</div>
      <div class="anno-detail-title">${escapeHtml(title)}</div>
      <div class="anno-detail-subtitle"><code>${docLabel}...</code> · ${currentAnnotations.length} annotations</div>
    </div>
    <div class="anno-detail-overview">
      ${detailStats(item)}
    </div>
    <div class="anno-toolbar">
      <div class="anno-filter" id="anno-filter"></div>
      <div class="anno-toolbar-actions">
        <button class="anno-open-reader" id="anno-open-reader">Open in Reader</button>
        <button class="anno-delete-all" id="anno-delete-all"${currentAnnotations.length === 0 ? " hidden" : ""}>Delete All ${currentAnnotations.length}</button>
      </div>
    </div>
    <div class="anno-list" id="anno-list"></div>
    <div class="anno-detail-empty" id="anno-empty"${currentAnnotations.length > 0 ? " hidden" : ""}>No annotations for this document.</div>
  `;

  setupDetailHandlers();
  renderFilter();
  renderList();
}

function setupDetailHandlers(): void {
  const openReaderBtn = detailEl.querySelector("#anno-open-reader") as HTMLButtonElement | null;
  if (openReaderBtn && currentItemId) {
    const targetItemId = currentItemId;
    openReaderBtn.addEventListener("click", () => {
      const params = new URLSearchParams({ itemId: targetItemId, category });
      void openKnowledgePage(`reader.html?${params}`);
    });
  }
  const deleteAllBtn = detailEl.querySelector("#anno-delete-all") as HTMLButtonElement | null;
  if (deleteAllBtn) {
    deleteAllBtn.addEventListener("click", async () => {
      if (!currentItemId) return;
      if (!confirm(`Delete all ${currentAnnotations.length} annotations for this document?`)) return;
      const itemId = currentItemId;
      try {
        await feedback.localWrite(currentAnnotations.map(a => a.annotation_id), () => client.deleteAnnotationsForItem(itemId));
        await loadDocs(null, page.signal);
      } catch (error) {
        alert(`Delete failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  }
}

function renderFilter(): void {
  const filterBar = detailEl.querySelector("#anno-filter");
  if (!filterBar) return;
  filterBar.innerHTML = "";

  const counts = new Map<string, number>();
  counts.set("all", currentAnnotations.length);
  for (const a of currentAnnotations) {
    const kind = annotationKind(a);
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }

  const types: Array<AnnotationType | "all"> = ["all", "summary", "highlight", "note", "todo", "tag"];
  for (const type of types) {
    const count = counts.get(type) ?? 0;
    if (count === 0 && type !== "all" && type !== currentFilter) continue;
    const btn = document.createElement("button");
    btn.className = "anno-filter-btn" + (currentFilter === type ? " active" : "");
    btn.textContent = `${type === "all" ? "All" : annotationKindLabel(type)} ${count}`;
    btn.addEventListener("click", () => {
      currentFilter = type;
      renderFilter();
      renderList();
    });
    filterBar.append(btn);
  }
}

function renderList(): void {
  const listEl = detailEl.querySelector("#anno-list");
  const emptyEl = detailEl.querySelector("#anno-empty");
  if (!listEl || !emptyEl) return;

  listEl.innerHTML = "";
  const filtered = currentFilter === "all"
    ? currentAnnotations
    : currentAnnotations.filter((a) => annotationKind(a) === currentFilter);

  if (filtered.length === 0) {
    emptyEl.removeAttribute("hidden");
    return;
  }
  emptyEl.setAttribute("hidden", "");

  for (const anno of filtered) {
    listEl.append(renderCard(anno));
  }

  // Update delete all count
  const deleteAllBtn = detailEl.querySelector("#anno-delete-all") as HTMLButtonElement | null;
  if (deleteAllBtn) {
    deleteAllBtn.textContent = `Delete All ${currentAnnotations.length}`;
    deleteAllBtn.hidden = currentAnnotations.length === 0;
  }
}

function renderCard(anno: Annotation): HTMLElement {
  const kind = annotationKind(anno);
  const done = annotationTodoDone(anno);
  const card = document.createElement("div");
  card.className = "anno-card" + (anno.orphaned ? " orphaned" : "") + (done ? " is-done" : "");

  const icon = annotationKindIcon(kind, done);
  const note = annotationNoteText(anno);
  const textRef = annotationTextRef(anno);
  let body = "";
  if (anno.type === "tag") {
    body = `#${escapeHtml(anno.label)}`;
  } else if (anno.type === "bookmark") {
    body = escapeHtml(anno.label ?? "");
  } else if (anno.type === "highlight") {
    body = `<span class="text-ref">${escapeHtml(anno.text_ref)}</span>`;
    if (anno.note) body += ` — ${escapeHtml(anno.note)}`;
  } else {
    body = note ? escapeHtml(note) : textRef ? escapeHtml(textRef) : "(empty)";
    if (textRef && note) body += `<div class="anno-card-quote">${escapeHtml(textRef)}</div>`;
  }

  let meta = `section: ${anno.section_id}`;
  if (anno.type === "summary" && "ai_model" in anno) {
    meta += `<span>model: ${escapeHtml((anno as { ai_model: string }).ai_model)}</span>`;
  }

  card.innerHTML = `
    <div class="anno-card-header">
      <span class="anno-card-type">
        ${icon} ${escapeHtml(annotationKindLabel(kind))}${anno.orphaned ? `<span class="orphaned-badge">⚠ orphaned</span>` : ""}
      </span>
      <button class="anno-card-delete" data-id="${anno.annotation_id}">Delete</button>
    </div>
    ${anno.type === "todo" ? `<label class="anno-card-todo"><input type="checkbox" class="anno-card-todo-checkbox"${done ? " checked" : ""}/> <span>${done ? "Done" : "Open"}</span></label>` : ""}
    <div class="anno-card-body">${body}</div>
    <div class="anno-card-meta">${meta}${anno.orphaned_at ? `<span>orphaned at ${anno.orphaned_at.slice(0, 10)}</span>` : ""}</div>
  `;

  const todoCheckbox = card.querySelector(".anno-card-todo-checkbox") as HTMLInputElement | null;
  todoCheckbox?.addEventListener("change", () => { void toggleTodo(anno, todoCheckbox.checked); });

  const deleteBtn = card.querySelector(".anno-card-delete") as HTMLButtonElement;
  deleteBtn.addEventListener("click", async () => {
    if (!currentItemId) return;
    if (!confirm(`Delete this ${kind} annotation?`)) return;
    const itemId = currentItemId;
    try {
      await feedback.localWrite([anno.annotation_id], () => client.deleteItemAnnotation(itemId, anno.annotation_id, anno.updated_at));
      await loadDocs(new Set([anno.doc_id]), page.signal);
    } catch (error) {
      alert(`Delete failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  return card;
}

async function toggleTodo(anno: Annotation, done: boolean): Promise<void> {
  if (anno.type !== "todo" || !currentItemId) return;
  const itemId = currentItemId;
  const updated: Annotation = {
    ...anno,
    status: done ? "done" : "open",
    updated_at: new Date().toISOString()
  };
  try {
    const result = await feedback.localWrite([updated], () => client.saveItemAnnotation(itemId, updated, anno.updated_at));
    if (!result.saved) throw new Error("The server rejected the update.");
    if (currentItemId && anno.doc_id === items.find(item => item.itemId === currentItemId)?.docId) {
      await loadDetail(currentItemId, page.signal);
    }
  } catch (error) {
    alert(`Update failed: ${error instanceof Error ? error.message : String(error)}`);
    renderList();
  }
}

function mustGet<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
}

function renderNavStats(): void {
  docCountEl.textContent = String(items.length);
  totalCountEl.textContent = String(items.reduce((sum, item) => sum + item.count, 0));
}

function summarizeTypes(types: Record<string, number>): string {
  return Object.entries(types)
    .filter(([, count]) => count > 0)
    .sort((left, right) => right[1] - left[1])
    .slice(0, 2)
    .map(([type, count]) => `${annotationKindLabel(type)} ${count}`)
    .join(" · ");
}

function detailStats(item: AnnotationItemSummary): string {
  const entries = Object.entries(item.types)
    .filter(([, count]) => count > 0)
    .sort((left, right) => right[1] - left[1]);
  const orphaned = currentAnnotations.filter((annotation) => annotation.orphaned).length;
  const topType = entries[0];
  const topTypeLabel = topType ? escapeHtml(annotationKindLabel(topType[0])) : "No active type";
  const topTypeValue = topType ? String(topType[1]) : "0";

  return [
    `<div class="anno-detail-stat"><span class="anno-detail-stat-label">Total</span><strong class="anno-detail-stat-value">${currentAnnotations.length}</strong><span class="anno-detail-stat-note">All annotations in this document</span></div>`,
    `<div class="anno-detail-stat"><span class="anno-detail-stat-label">Leading Type</span><strong class="anno-detail-stat-value">${topTypeLabel}</strong><span class="anno-detail-stat-note">${topTypeValue} item(s)</span></div>`,
    `<div class="anno-detail-stat"><span class="anno-detail-stat-label">Orphaned</span><strong class="anno-detail-stat-value">${orphaned}</strong><span class="anno-detail-stat-note">${orphaned > 0 ? "Needs review" : "Nothing pending"}</span></div>`
  ].join("");
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
