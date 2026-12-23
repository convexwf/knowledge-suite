import { createKnowledgeApiClient } from "./api-client.js";
import { annotationContextKey, readAnnotationContext } from "./annotation-context.js";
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
import { getReaderCacheScope } from "./reader-cache.js";
import { hasServerProfileChange } from "./server-profiles.js";
import { getSettings } from "./settings.js";
import { annotationSnapshot, overviewSnapshot } from "./sync-changes.js";
import { openKnowledgePage } from "./tabs.js";
import { bindThemeModePreference } from "./theme.js";
import type { Annotation, AnnotationContext, AnnotationItemSummary, AnnotationType } from "./types.js";

type AnnotationFilter = AnnotationType | "all" | "open-todo";
type EditableAnnotation = Extract<Annotation, { type: "highlight" | "note" | "todo" | "summary" }>;
interface Draft {
  annotation: EditableAnnotation;
  value: string;
  saving: boolean;
  error?: string;
}

const settings = await getSettings();
bindThemeModePreference(settings.themeMode);
const query = new URLSearchParams(globalThis.location.search);
const category = query.get("category") || "default";
const client = createKnowledgeApiClient(settings, category);
const cacheScope = getReaderCacheScope(settings, category);
const requestedItemId = query.get("itemId");

const navList = element<HTMLDivElement>("anno-nav-list");
const documentSearch = element<HTMLInputElement>("anno-doc-search");
const documentCount = element<HTMLParagraphElement>("anno-nav-count");
const workspaceStatus = element<HTMLParagraphElement>("anno-workspace-status");
const detail = element<HTMLElement>("anno-document");
const title = element<HTMLHeadingElement>("anno-title");
const detailCount = element<HTMLParagraphElement>("anno-document-count");
const annotationSearch = element<HTMLInputElement>("anno-search");
const filters = element<HTMLDivElement>("anno-filter");
const list = element<HTMLDivElement>("anno-list");
const empty = element<HTMLParagraphElement>("anno-empty");
const deleteAll = element<HTMLButtonElement>("anno-delete-all");
const documentMenu = element<HTMLDetailsElement>("anno-document-menu");
const feedback = new PageFeedback(element<HTMLElement>("annotations-toast"));
const page = new AbortController();

let items: AnnotationItemSummary[] = [];
let currentItem: AnnotationItemSummary | undefined;
let annotations: Annotation[] = [];
let filter: AnnotationFilter = "all";
let draft: Draft | undefined;
let indexSequence = 0;
let detailSequence = 0;
let hasIndex = false;
let hasDetail = false;
let loadingDetail = false;
let detailError: string | undefined;
const writing = new Set<string>();
const contextRequests = new Map<string, Promise<AnnotationContext | undefined>>();
interface ContextControls {
  trigger: HTMLButtonElement;
  panel: HTMLElement;
  quote?: HTMLElement;
}
interface ContextPreview {
  key: string;
  annotation: Annotation;
  itemId: string;
  controls: ContextControls;
  status: "loading" | "ready" | "unavailable" | "error";
  context?: AnnotationContext;
}
let preview: ContextPreview | undefined;

// Let the click finish before collapsing the preview and shifting the cards below it.
document.addEventListener("click", dismissTransientControls);
document.addEventListener("keydown", event => {
  if (event.key !== "Escape" || event.defaultPrevented) return;
  const openMenu = document.querySelector<HTMLDetailsElement>(".anno-menu[open]");
  if (openMenu) {
    openMenu.open = false;
    openMenu.querySelector("summary")?.focus();
  } else if (preview) {
    closeContext(true);
  } else return;
  event.preventDefault();
});

element<HTMLButtonElement>("back-to-items").addEventListener("click", () => {
  if (!canLeaveDraft()) return;
  const path = category === "default" ? "items.html" : `items.html?category=${encodeURIComponent(category)}`;
  void openKnowledgePage(path);
});
documentSearch.addEventListener("input", renderNav);
annotationSearch.addEventListener("input", renderList);
element<HTMLButtonElement>("anno-open-reader").addEventListener("click", () => openReader());
deleteAll.addEventListener("click", () => {
  documentMenu.open = false;
  void deleteDocumentAnnotations();
});

const unsubscribe = subscribeToChanges({ settings, category, refresh: { annotations: loadDocs } });
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !hasServerProfileChange(changes)) return;
  page.abort();
  unsubscribe();
  globalThis.location.reload();
});
await loadInitialIndex();

async function loadInitialIndex(): Promise<void> {
  try {
    await loadDocs(null, page.signal);
  } catch (error) {
    if (page.signal.aborted) return;
    workspaceStatus.hidden = false;
    workspaceStatus.replaceChildren(message(error), " ", button("Retry", () => void loadInitialIndex()));
  }
}

async function loadDocs(docIds: ReadonlySet<string> | null, signal: AbortSignal): Promise<void> {
  const sequence = ++indexSequence;
  const result = await client.listAnnotationItems(signal);
  if (signal.aborted || sequence !== indexSequence) return;
  const previousItems = items;
  const previousItem = currentItem;
  items = result.items;
  const selected = items.find(item => item.itemId === previousItem?.itemId);
  if (hasIndex) {
    const previousItemId = previousItem?.itemId ?? null;
    feedback.record(overviewSnapshot(previousItems, previousItemId), overviewSnapshot(items, previousItemId));
  }
  hasIndex = true;

  if (selected && selected.docId === previousItem?.docId) {
    currentItem = selected;
    renderNav();
    if (!docIds || docIds.has(selected.docId)) await loadDetail(selected, signal);
    return;
  }
  // Keep a local draft readable if synchronization removes the source.
  if (draft && previousItem) {
    detailError = "This document or annotation has changed. Copy your draft before leaving.";
    renderNav();
    renderDetail();
    return;
  }
  const next = selected ?? items.find(item => item.itemId === requestedItemId) ?? items[0];
  await selectItem(next, signal);
}

function renderNav(): void {
  documentCount.textContent = `${items.length} documents · ${items.reduce((sum, item) => sum + item.count, 0)} annotations`;
  const term = searchTerm(documentSearch.value);
  const matching = items.filter(item => searchTerm(itemTitle(item)).includes(term));
  navList.replaceChildren();
  for (const item of matching) {
    const row = button("", () => {
      if (currentItem?.itemId === item.itemId || !canLeaveDraft()) return;
      void selectItem(item, page.signal);
    }, "anno-nav-item");
    row.setAttribute("aria-current", String(currentItem?.itemId === item.itemId));
    row.append(
      textElement("span", itemTitle(item), "anno-nav-item-title"),
      textElement("span", String(item.count), "anno-nav-item-count")
    );
    const types = Object.entries(item.types).filter(([, count]) => count > 0)
      .sort((left, right) => right[1] - left[1]).slice(0, 2)
      .map(([type, count]) => `${annotationKindLabel(type)} ${count}`).join(" · ");
    if (types) row.append(textElement("span", types, "anno-muted"));
    navList.append(row);
  }
  if (!matching.length && term) navList.append(textElement("p", "No matching documents.", "anno-empty"));
}

async function selectItem(item: AnnotationItemSummary | undefined, signal: AbortSignal): Promise<void> {
  ++detailSequence;
  closeContext();
  feedback.resetScope();
  currentItem = item;
  annotations = [];
  draft = undefined;
  filter = "all";
  annotationSearch.value = "";
  documentMenu.open = false;
  hasDetail = false;
  loadingDetail = Boolean(item);
  detailError = undefined;
  renderNav();
  renderDetail();
  if (item) await loadDetail(item, signal);
}

async function loadDetail(item: AnnotationItemSummary, signal: AbortSignal): Promise<void> {
  const sequence = ++detailSequence;
  const isCurrent = () => !signal.aborted && sequence === detailSequence
    && currentItem?.itemId === item.itemId && currentItem.docId === item.docId;
  try {
    const result = await client.itemAnnotations(item.itemId, signal);
    if (!isCurrent()) return;
    const previous = annotations;
    annotations = result.annotations;
    if (hasDetail) feedback.record(annotationSnapshot(previous), annotationSnapshot(annotations));
    hasDetail = true;
    detailError = undefined;
  } catch (error) {
    if (!isCurrent()) return;
    detailError = message(error);
  }
  loadingDetail = false;
  renderDetail();
}

function renderDetail(): void {
  detail.hidden = !currentItem;
  workspaceStatus.hidden = Boolean(currentItem);
  if (!currentItem) {
    list.replaceChildren();
    filters.replaceChildren();
    workspaceStatus.textContent = "No annotated documents yet.";
    return;
  }
  title.textContent = itemTitle(currentItem);
  const orphaned = annotations.filter(annotation => annotation.orphaned).length;
  detailCount.textContent = hasDetail
    ? `${annotations.length} annotations${orphaned ? ` · ${orphaned} source locations unavailable` : ""}`
    : "";
  deleteAll.disabled = !annotations.length || Boolean(draft) || writing.size > 0;
  renderFilters();
  renderList();
}

function renderFilters(): void {
  const counts = new Map<AnnotationFilter, number>([["all", annotations.length]]);
  for (const annotation of annotations) {
    const kind = annotationKind(annotation);
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
    if (annotation.type === "todo" && !annotationTodoDone(annotation)) {
      counts.set("open-todo", (counts.get("open-todo") ?? 0) + 1);
    }
  }
  const options: AnnotationFilter[] = ["all", "note", "highlight", "todo", "open-todo", "summary", "tag", "bookmark"];
  const restoreFocus = filters.contains(document.activeElement);
  filters.replaceChildren();
  for (const option of options) {
    const count = counts.get(option) ?? 0;
    if (!count && option !== "all" && option !== filter) continue;
    const label = option === "all" ? "All" : option === "open-todo" ? "Open todos" : annotationKindLabel(option);
    const chip = button(`${label} ${count}`, () => {
      filter = option;
      renderFilters();
      renderList();
    }, "anno-filter-btn");
    chip.setAttribute("aria-pressed", String(option === filter));
    filters.append(chip);
    if (restoreFocus && option === filter) chip.focus();
  }
}

function renderList(): void {
  const active = document.activeElement;
  const selection = active instanceof HTMLTextAreaElement && list.contains(active)
    ? [active.selectionStart, active.selectionEnd] as const : undefined;
  const term = searchTerm(annotationSearch.value);
  const matching = annotations.filter(annotation => matches(annotation, term));
  if (draft && !matching.some(a => a.annotation_id === draft?.annotation.annotation_id)) {
    matching.unshift(draft.annotation);
  }
  list.replaceChildren(...matching.map(renderCard));
  if (preview && !list.contains(preview.controls.panel)) closeContext();
  if (selection) {
    const input = list.querySelector("textarea");
    input?.focus();
    input?.setSelectionRange(...selection);
  }
  empty.hidden = !(loadingDetail || detailError || matching.length === 0);
  if (detailError) {
    empty.replaceChildren(detailError);
    const item = currentItem;
    if (item) empty.append(" ", button("Retry", () => void loadDocs(null, page.signal).catch(error => feedback.show(message(error), "danger"))));
  } else {
    empty.textContent = loadingDetail ? "Loading annotations…"
      : annotations.length ? "No annotations match these filters." : "No annotations for this document.";
  }
}

function matches(annotation: Annotation, term: string): boolean {
  if (filter === "open-todo") {
    if (annotation.type !== "todo" || annotationTodoDone(annotation)) return false;
  } else if (filter !== "all" && filter !== annotationKind(annotation)) {
    return false;
  }
  return !term || searchTerm([
    annotationBody(annotation), annotationTextRef(annotation), annotation.created_by?.name
  ].join(" ")).includes(term);
}

function renderCard(annotation: Annotation): HTMLElement {
  const kind = annotationKind(annotation);
  const done = annotationTodoDone(annotation);
  const card = document.createElement("article");
  card.className = "anno-card" + (annotation.orphaned ? " orphaned" : "") + (done ? " is-done" : "");
  card.dataset.annotationId = annotation.annotation_id;
  const header = textElement("div", "", "anno-card-header");
  header.append(textElement("span", `${annotationKindIcon(kind, done)} ${annotationKindLabel(kind)}`, "anno-card-type"));
  if (annotation.orphaned) {
    header.append(textElement("span", "Original location unavailable", "anno-card-orphaned"));
  }
  if (annotation.type === "todo") {
    const label = textElement("label", "", "anno-card-todo");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = done;
    checkbox.disabled = writing.has(annotation.annotation_id) || draft?.annotation.annotation_id === annotation.annotation_id;
    checkbox.addEventListener("change", () => void toggleTodo(annotation, checkbox));
    label.append(checkbox, done ? "Done" : "Open");
    header.append(label);
  }
  card.append(header);

  const editing = draft?.annotation.annotation_id === annotation.annotation_id ? draft : undefined;
  if (editing) {
    card.append(renderEditor(editing));
  } else {
    card.append(textElement("p", annotationBody(annotation) || "(empty)", "anno-card-body"));
  }
  const quote = annotationTextRef(annotation);
  const sourceRow = textElement("div", "", "anno-source-row");
  let savedQuote: HTMLElement | undefined;
  if (quote && annotationNoteText(annotation).trim()) {
    savedQuote = textElement("blockquote", quote, "anno-card-quote");
    sourceRow.append(savedQuote);
  }

  const footer = textElement("div", "", "anno-card-footer");
  const date = new Date(annotation.updated_at);
  const meta = textElement("div", "", "anno-card-meta");
  if (annotation.created_by?.name) meta.append(textElement("span", annotation.created_by.name));
  if (!Number.isNaN(date.valueOf())) {
    const time = textElement("time", date.toLocaleDateString());
    time.dateTime = annotation.updated_at;
    time.title = date.toLocaleString();
    meta.append(time);
  }

  const actions = textElement("div", "", "anno-actions");
  const itemId = currentItem?.itemId;
  if (itemId) {
    const key = annotationContextKey(cacheScope, itemId, annotation);
    const panel = textElement("section", "", "anno-context-preview");
    panel.id = `anno-context-${annotation.annotation_id}`;
    panel.setAttribute("aria-label", "Source context");
    panel.hidden = true;
    const trigger = iconButton("View context", "context", () => toggleContext(key, itemId, annotation, controls));
    trigger.setAttribute("aria-controls", panel.id);
    trigger.setAttribute("aria-expanded", "false");
    const controls = { trigger, panel, quote: savedQuote };
    if (savedQuote) {
      sourceRow.append(trigger);
      card.append(sourceRow);
    } else {
      actions.append(trigger);
    }
    card.append(panel);
    if (preview?.key === key) {
      preview.controls = controls;
      renderContext(preview);
    }
  }
  if (editable(annotation)) actions.append(button("Edit", () => startEdit(annotation)));
  actions.append(button("Copy", () => void copyText(editing?.value ?? annotationBody(annotation))));
  const context = textElement("p", `Section ${annotation.section_id}${annotation.type === "summary" ? ` · ${annotation.ai_model}` : ""}`, "anno-card-context");
  context.hidden = true;
  const menu = textElement("details", "", "anno-menu");
  const summary = textElement("summary", "⋯");
  summary.setAttribute("aria-label", "Annotation actions");
  const menuContent = textElement("div", "", "anno-menu-content");
  const deleteButton = button("Delete", () => {
    menu.open = false;
    void deleteAnnotation(annotation);
  }, "anno-danger");
  deleteButton.disabled = Boolean(draft) || writing.has(annotation.annotation_id);
  menuContent.append(button("Toggle source details", () => {
    menu.open = false;
    context.hidden = !context.hidden;
  }), deleteButton);
  menu.append(summary, menuContent);
  actions.append(menu);
  footer.append(meta, actions);
  card.append(footer, context);
  return card;
}

function iconButton(label: string, icon: "context" | "reader", action: () => void): HTMLButtonElement {
  const control = button("", action, "anno-icon-button");
  control.setAttribute("aria-label", label);
  control.title = label;
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(svg.namespaceURI, "path");
  path.setAttribute("d", icon === "context"
    ? "M5 5h14M5 19h14M5 9h14v6H5z"
    : "M13 5h6v6M19 5l-9 9M10 5H5v14h14v-5");
  svg.append(path);
  control.append(svg);
  return control;
}

function dismissTransientControls(event: Event): void {
  if (!(event.target instanceof Node)) return;
  const target = event.target;
  if (preview && !preview.controls.panel.contains(target) && !preview.controls.trigger.contains(target)) {
    closeContext();
  }
  for (const menu of Array.from(document.querySelectorAll<HTMLDetailsElement>(".anno-menu[open]"))) {
    if (!menu.contains(target)) menu.open = false;
  }
}

function toggleContext(key: string, itemId: string, annotation: Annotation, controls: ContextControls): void {
  const alreadyOpen = preview?.key === key;
  closeContext();
  if (alreadyOpen) return;
  preview = { key, itemId, annotation, controls, status: "loading" };
  void loadContext(preview);
}

function closeContext(returnFocus = false): void {
  if (!preview) return;
  const { trigger, panel, quote } = preview.controls;
  preview = undefined;
  trigger.setAttribute("aria-expanded", "false");
  trigger.setAttribute("aria-label", "View context");
  trigger.title = "View context";
  panel.hidden = true;
  if (quote) quote.hidden = false;
  if (returnFocus) trigger.focus();
}

async function loadContext(request: ContextPreview): Promise<void> {
  request.status = "loading";
  renderContext(request);
  let pending = contextRequests.get(request.key);
  if (!pending) {
    pending = readAnnotationContext(client, cacheScope, request.itemId, request.annotation, page.signal)
      .finally(() => contextRequests.delete(request.key));
    contextRequests.set(request.key, pending);
  }
  try {
    request.context = await pending;
    request.status = request.context ? "ready" : "unavailable";
  } catch {
    request.status = "error";
  }
  if (preview === request && !page.signal.aborted) renderContext(request);
}

function renderContext(request: ContextPreview): void {
  const { panel, trigger, quote } = request.controls;
  const context = request.context;
  const savedQuote = annotationTextRef(request.annotation);
  panel.hidden = false;
  trigger.setAttribute("aria-expanded", "true");
  trigger.setAttribute("aria-label", "Hide context");
  trigger.title = "Hide context";
  panel.setAttribute("aria-busy", String(request.status === "loading"));
  panel.replaceChildren();

  const header = textElement("div", "", "anno-context-header");
  if (context?.heading) header.append(textElement("span", context.heading));
  if (!request.annotation.orphaned) header.append(iconButton("Open source in Reader", "reader", () => openReader(request.annotation)));
  if (header.childElementCount) panel.append(header);

  if (request.status === "ready" && context) {
    if (context.before) panel.append(textElement("p", context.before, "anno-context-neighbor"));
    const center = textElement("p", context.target, "anno-context-target");
    const start = savedQuote ? context.target.indexOf(savedQuote) : -1;
    if (start >= 0 && savedQuote) {
      center.replaceChildren(context.target.slice(0, start), textElement("mark", savedQuote),
        context.target.slice(start + savedQuote.length));
      if (quote) quote.hidden = true;
    } else if (quote) {
      quote.hidden = false;
    }
    panel.append(center);
    if (context.after) panel.append(textElement("p", context.after, "anno-context-neighbor"));
    return;
  }

  if (quote) quote.hidden = false;
  const notice = textElement("div", "", "anno-context-status");
  notice.setAttribute("role", "status");
  if (request.status === "loading") notice.textContent = "Loading context…";
  if (request.status === "unavailable") notice.textContent = "Original location unavailable";
  if (request.status === "error") {
    notice.append("Context unavailable ", button("Retry", () => void loadContext(request)));
  }
  panel.append(notice);
}

function editable(annotation: Annotation): annotation is EditableAnnotation {
  return annotation.type !== "tag" && annotation.type !== "bookmark";
}

function startEdit(annotation: EditableAnnotation): void {
  if (draft?.annotation.annotation_id === annotation.annotation_id || !canLeaveDraft()) return;
  if (writing.has(annotation.annotation_id)) return;
  draft = { annotation, value: annotationNoteText(annotation), saving: false };
  renderDetail();
  list.querySelector("textarea")?.focus();
}

function renderEditor(edit: Draft): HTMLElement {
  const form = textElement("form", "", "anno-editor");
  const input = document.createElement("textarea");
  input.setAttribute("aria-label", "Edit annotation text");
  input.value = edit.value;
  input.disabled = edit.saving;
  input.addEventListener("input", () => { edit.value = input.value; });
  const controls = textElement("div", "", "anno-actions");
  const save = textElement("button", edit.saving ? "Saving…" : "Save", "anno-primary");
  save.type = "submit";
  save.disabled = edit.saving;
  const cancel = button("Cancel", () => { draft = undefined; renderDetail(); });
  cancel.disabled = edit.saving;
  controls.append(save, cancel);
  form.append(input, controls);
  if (edit.error) {
    const error = textElement("div", edit.error, "anno-edit-error");
    error.setAttribute("role", "alert");
    form.append(error);
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    void saveDraft(edit);
  });
  return form;
}

async function saveDraft(edit: Draft): Promise<void> {
  const item = currentItem;
  if (!item || edit.saving) return;
  if (!edit.value.trim() && edit.annotation.type !== "highlight") {
    edit.error = "Enter some text before saving.";
    renderList();
    return;
  }
  edit.saving = true;
  edit.error = undefined;
  renderList();
  try {
    const updated = { ...edit.annotation, note: edit.value, updated_at: new Date().toISOString() };
    const result = await feedback.localWrite([updated], () => client.saveItemAnnotation(item.itemId, updated, edit.annotation.updated_at));
    if (!result.saved) throw new Error("The library did not save this edit.");
    if (draft === edit) draft = undefined;
    feedback.show("Annotation saved", "success");
    await loadDetail(item, page.signal);
  } catch (error) {
    edit.error = message(error);
  } finally {
    edit.saving = false;
    renderDetail();
  }
}

async function toggleTodo(annotation: Annotation, checkbox: HTMLInputElement): Promise<void> {
  const item = currentItem;
  if (!item || annotation.type !== "todo" || writing.has(annotation.annotation_id)) return;
  writing.add(annotation.annotation_id);
  checkbox.disabled = true;
  const updated: Annotation = { ...annotation, status: checkbox.checked ? "done" : "open", updated_at: new Date().toISOString() };
  try {
    const result = await feedback.localWrite([updated], () => client.saveItemAnnotation(item.itemId, updated, annotation.updated_at));
    if (!result.saved) throw new Error("The library did not save this change.");
    if (currentItem?.docId === item.docId) await loadDetail(item, page.signal);
  } catch (error) {
    feedback.show(message(error), "danger");
  } finally {
    writing.delete(annotation.annotation_id);
    if (currentItem?.docId === item.docId) renderDetail();
  }
}

async function deleteAnnotation(annotation: Annotation): Promise<void> {
  const item = currentItem;
  if (!item || draft || writing.has(annotation.annotation_id)) return;
  if (!confirm(`Delete this ${annotationKindLabel(annotationKind(annotation)).toLowerCase()}?`)) return;
  writing.add(annotation.annotation_id);
  renderDetail();
  try {
    await feedback.localWrite([annotation.annotation_id], () => client.deleteItemAnnotation(item.itemId, annotation.annotation_id, annotation.updated_at));
    await loadDocs(new Set([item.docId]), page.signal);
  } catch (error) {
    feedback.show(message(error), "danger");
  } finally {
    writing.delete(annotation.annotation_id);
    renderDetail();
  }
}

async function deleteDocumentAnnotations(): Promise<void> {
  const item = currentItem;
  if (!item || !annotations.length || draft || writing.size) return;
  if (!confirm(`Delete all ${annotations.length} annotations for this document?`)) return;
  deleteAll.disabled = true;
  try {
    await feedback.localWrite(annotations.map(annotation => annotation.annotation_id), () => client.deleteAnnotationsForItem(item.itemId));
    await loadDocs(null, page.signal);
  } catch (error) {
    feedback.show(message(error), "danger");
  } finally {
    renderDetail();
  }
}

function openReader(annotation?: Annotation): void {
  if (!currentItem || !canLeaveDraft()) return;
  const params = new URLSearchParams({ itemId: currentItem.itemId, category });
  if (annotation) params.set("annotationId", annotation.annotation_id);
  void openKnowledgePage(`reader.html?${params}`);
}

function canLeaveDraft(): boolean {
  return !draft || (!draft.saving && (draft.value === annotationNoteText(draft.annotation) || confirm("Discard your unsaved edit?")));
}

async function copyText(value: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(value);
    feedback.show("Copied", "success");
  } catch (error) {
    feedback.show(message(error), "danger");
  }
}

function annotationBody(annotation: Annotation): string {
  if (annotation.type === "tag") return `#${annotation.label}`;
  if (annotation.type === "bookmark") return annotation.label ?? "";
  const note = annotationNoteText(annotation);
  return note.trim() ? note : annotationTextRef(annotation) ?? "";
}

function itemTitle(item: AnnotationItemSummary): string {
  return item.displayTitle ?? item.title ?? item.normalizedUrl ?? item.itemId;
}

function searchTerm(value: string): string {
  return value.trim().toLocaleLowerCase();
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function element<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

function textElement<K extends keyof HTMLElementTagNameMap>(tag: K, value: string, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.textContent = value;
  if (className) node.className = className;
  return node;
}

function button(label: string, action: () => void, className?: string): HTMLButtonElement {
  const node = textElement("button", label, className);
  node.type = "button";
  node.addEventListener("click", action);
  return node;
}
