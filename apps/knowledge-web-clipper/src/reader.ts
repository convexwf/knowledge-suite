import { createKnowledgeApiClient, ReadingProgressConflictError } from "./api-client.js";
import { subscribeToChanges } from "./change-subscription.js";
import { PageFeedback } from "./page-feedback.js";
import { annotationSnapshot, translationSnapshot } from "./sync-changes.js";
import {
  annotationHasNote,
  annotationKind,
  annotationKindIcon,
  annotationKindLabel,
  annotationNoteText,
  annotationTextRef,
  annotationTodoDone
} from "./annotation-utils.js";
import { stripSectionAnchors } from "./markdown-utils.js";
import { renderDocument, renderTranslationPart } from "./reader-renderer.js";
import { groupTranslationParts, type TranslationDisplayGroup } from "./translation-layout.js";
import { buildSectionElementIndex, sectionIdAtReadingLine } from "./reader-progress.js";
import { ReadingActivityCapture } from "./reading-activity-capture.js";
import { ReadingActivityQueue } from "./reading-activity-queue.js";
import { collectSectionIds, nearestOutlineTarget } from "./reader-outline-sync.js";
import { getSettings, setActiveServerProfile } from "./settings.js";
import { bindThemeModePreference } from "./theme.js";
import { hasServerProfileChange, renderServerProfileOptions } from "./server-profiles.js";
import { openKnowledgePage } from "./tabs.js";
import {
  CachedReadingProgress,
  deleteCachedReaderItem,
  getCachedAsset,
  getCachedProgress,
  getCachedReaderItem,
  getCachedTranslation,
  getReaderCacheScope,
  getReaderItemCacheKey,
  getReaderProgressCacheKey,
  getReaderServerScope,
  getReaderTranslationCacheKey,
  putCachedAsset,
  putCachedProgress,
  putCachedReaderItem,
  putCachedTranslation
} from "./reader-cache.js";
import {
  Annotation,
  DocumentOutlineEntry,
  DocumentOutlineResult,
  KnowledgeDocument,
  KnowledgeItem,
  ReaderBootstrapResult,
  ReadingProgressSnapshot,
  RawDoc,
  TranslationBundlePart,
  TranslationBundleResponse
} from "./types.js";

const titleOutput = mustGet<HTMLElement>("reader-title");
const kickerOutput = mustGet<HTMLElement>("reader-kicker");
const metaOutput = mustGet<HTMLElement>("reader-meta");
const contentOutput = mustGet<HTMLElement>("reader-content");
const feedback = new PageFeedback(mustGet<HTMLElement>("reader-toast"));
const outlineOutput = mustGet<HTMLElement>("outline-list");
const exportButton = mustGet<HTMLButtonElement>("export-markdown");
const readerCacheStatus = mustGet<HTMLElement>("reader-cache-status");
const reparseButton = mustGet<HTMLButtonElement>("reparse-item");
const backButton = mustGet<HTMLButtonElement>("back-to-items");
const bottomBackButton = mustGet<HTMLButtonElement>("back-to-items-bottom");
const topButton = mustGet<HTMLButtonElement>("back-to-top");
const outlineCollapseToggle = mustGet<HTMLButtonElement>("outline-collapse-toggle");
const annotationPanelToggle = mustGet<HTMLButtonElement>("annotation-panel-toggle");
const annotationBody = mustGet<HTMLElement>("annotation-body");
const annotationPanel = mustGet<HTMLElement>("annotation-panel");
const readerLayout = mustGet<HTMLElement>("reader-layout");
const readerSourceOutput = mustGet<HTMLElement>("reader-source");
const readerStateOutput = mustGet<HTMLElement>("reader-state");
const readerCollectionOutput = mustGet<HTMLElement>("reader-collection");
const readerAnnotationCountOutput = mustGet<HTMLElement>("reader-annotation-count");
const collectionNav = mustGet<HTMLElement>("collection-nav");
const prevInCollectionBtn = mustGet<HTMLButtonElement>("prev-in-collection");
const nextInCollectionBtn = mustGet<HTMLButtonElement>("next-in-collection");
const serverProfileSelect = mustGet<HTMLSelectElement>("server-profile");

let settings = await getSettings();
bindThemeModePreference(settings.themeMode);
const query = new URLSearchParams(globalThis.location.search);
const category = query.get("category") || "default";
let client = createKnowledgeApiClient(settings, category);
const itemId = query.get("itemId") || undefined;
const requestedAnnotationId = query.get("annotationId");
let annotationJumpPending = Boolean(requestedAnnotationId);
let annotationJumpFound = false;
let currentItemId = itemId || "";
let currentMarkdown = "";
let currentDocument: KnowledgeDocument | undefined;
let currentItem: KnowledgeItem | undefined;
let currentRawdoc: RawDoc | undefined;
let currentReaderBootstrap: ReaderBootstrapResult | undefined;
let readerEtag: string | undefined;
let snapshotSequence = 0;
let appliedAnnotationSequence = 0;
let stopSubscription: (() => void) | undefined;
let subscriptionKey = "";
let hasLiveAnnotations = false;
let hasLiveTranslation = false;
let documentReload: Promise<void> | undefined;
const hiddenAnnotationTypes = new Set<string>();
let currentAnnotations: Annotation[] = [];
let annotationToolbar: { element: HTMLElement; selection: AnnotationSelection } | undefined;
let activeAnnotationEditorClose: ((reason: "cancel" | "saved") => void) | null = null;
let checkAnnotationEditor: (() => boolean) | undefined;
const annotationDrafts = new Map<string, { text: string; color: string; status: "open" | "done"; baseUpdatedAt?: string }>();
const ANNOTATION_COLOR_PRESETS = ["#fff2a8", "#d7f0c2", "#cfe2ff", "#ffd7e6", "#e6d9ff", "#ffe2c2"];
let currentDocId = "";
let currentReaderCacheScope = "";
let currentReaderCacheKey = "";
let currentProgressCacheKey = "";
let lastLocalReadingSectionId: string | null = null;
let pendingReadingProgress: { itemId: string; sectionId: string | null } | undefined;
let progressRetryTimer: number | undefined;
let progressRetryDelayMs = 2000;
let progressSyncInFlight = false;
let progressRetryNoticeShown = false;
let readerUserInteracted = false;
let collectionIdsForCurrentItem: string[] = [];
let readerLoadGeneration = 0;
let readerStatusTimer: number | undefined;
let collectionNavData: {
  previous: { itemId: string; title?: string; normalizedUrl?: string } | null;
  next: { itemId: string; title?: string; normalizedUrl?: string } | null;
} = { previous: null, next: null };
const objectUrls = new Set<string>();
let translationBundle: TranslationBundleResponse | undefined;
let translationTargetLang = settings.translationTargetLang;
let translationCacheKey = "";
let translationCacheEtag: string | undefined;
let translationLoadGeneration = 0;
let translationCacheReady: Promise<void> = Promise.resolve();
let translationEndpointAvailable = true;
const collapsedTranslationParts = readCollapsedTranslationParts();
let profileSwitchInProgress = false;
let updateCheckGeneration = 0;
let sectionElementIndex = new Map<string, HTMLElement>();
let contentSectionIds: string[] = [];
let outlineTargets = new Set<string>();
let outlineLinkByTarget = new Map<string, HTMLAnchorElement>();
let outlineAncestorsByTarget = new Map<string, OutlineAncestor[]>();
let activeOutlineTarget: string | null = null;
let outlineSyncFrame: number | null = null;
let outlineSyncSuppressedUntil = 0;
let sectionFlashTimer: number | undefined;
let readingProgressReady = false;
let readingProgressTimer: number | undefined;
let lastPersistedReadingSectionId: string | null = null;
let readingProgressRevision = 0;
let readingProgressWriteQueue: Promise<void> = Promise.resolve();
let readingActivityCapture: ReadingActivityCapture | undefined;
const readingActivityQueue = new ReadingActivityQueue(
  getReaderServerScope(settings), client.uploadReadingActivity, (message) => feedback.show(message, "warning")
);

renderServerProfileOptions(serverProfileSelect, settings);

serverProfileSelect.addEventListener("change", () => {
  void switchServerProfile(serverProfileSelect.value);
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  if (hasServerProfileChange(changes)) {
    ++readerLoadGeneration;
    stopReadingActivity();
    readingActivityQueue.dispose();
    stopReaderSubscription();
    void reloadServerProfile();
  } else if (changes.translationTargetLang) {
    void getSettings().then(updated => {
      translationTargetLang = updated.translationTargetLang;
      syncReaderSubscription();
    });
  }
});

backButton.addEventListener("click", () => {
  void openKnowledgePage(itemsPagePath());
});

bottomBackButton.addEventListener("click", () => {
  void openKnowledgePage(itemsPagePath());
});

topButton.addEventListener("click", () => {
  readingActivityCapture?.suppressForJump();
  globalThis.scrollTo({ top: 0, behavior: "smooth" });
});

globalThis.addEventListener("scroll", () => {
  topButton.hidden = globalThis.scrollY < 360;
  scheduleReadingProgressSave();
  scheduleOutlineSync();
}, { passive: true });

for (const eventName of ["wheel", "touchstart", "pointerdown", "keydown"] as const) {
  globalThis.addEventListener(eventName, () => {
    readerUserInteracted = true;
  }, { passive: true });
}

globalThis.addEventListener("online", () => {
  if (pendingReadingProgress) void syncPendingReadingProgress();
});

outlineCollapseToggle.addEventListener("click", () => {
  const collapsed = outlineCollapseToggle.dataset.collapsed === "true";
  outlineCollapseToggle.dataset.collapsed = collapsed ? "false" : "true";
  outlineCollapseToggle.textContent = collapsed ? "Collapse all" : "Expand all";
  const toggles = Array.from(outlineOutput.querySelectorAll(".outline-toggle"));
  for (const toggle of toggles) {
    const btn = toggle as HTMLButtonElement;
    const childList = btn.parentElement?.querySelector(":scope > .outline-tree") as HTMLElement | null;
    if (!childList) continue;
    if (collapsed) {
      btn.dataset.expanded = "true";
      btn.textContent = "▾";
      childList.hidden = false;
    } else {
      btn.dataset.expanded = "false";
      btn.textContent = "▸";
      childList.hidden = true;
    }
  }
});

annotationPanelToggle.addEventListener("click", () => {
  const collapsed = annotationPanelToggle.dataset.collapsed === "true";
  annotationPanelToggle.dataset.collapsed = collapsed ? "false" : "true";
  annotationPanelToggle.textContent = collapsed ? "◀" : "▶";
  annotationPanelToggle.title = collapsed ? "Hide annotations" : "Show annotations";
  annotationBody.hidden = !collapsed;
  annotationPanel.classList.toggle("collapsed", !collapsed);
  readerLayout.classList.toggle("annot-visible", collapsed);
});

prevInCollectionBtn.addEventListener("click", () => navigateInCollection("prev"));
nextInCollectionBtn.addEventListener("click", () => navigateInCollection("next"));

exportButton.addEventListener("click", () => { void exportCurrentMarkdown(); });

reparseButton.addEventListener("click", () => {
  if (itemId) {
    if (isGitHubRawdoc(currentRawdoc)) {
      void refreshCurrentItem(itemId);
    } else {
      void reparseCurrentItem(itemId);
    }
  }
});

contentOutput.addEventListener("mouseup", (event) => {
  if (!currentDocId || event.button !== 0) return;
  const selection = captureAnnotationSelection(event);
  if (selection) showAnnotationToolbar(selection);
});

contentOutput.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  if (target.closest(".annotation-popup, #annotation-toolbar")) return;
  if (target.closest(".section-translation")) return;
  const sectionElement = target.closest<HTMLElement>("[data-section-id]");
  const sectionId = sectionElement?.dataset.sectionId;
  if (!sectionId || outlineTargets.size === 0) return;
  outlineSyncSuppressedUntil = 0;
  setActiveOutlineTarget(nearestOutlineTarget(contentSectionIds, outlineTargets, sectionId));
});

// Dismiss before the next interaction. A click that finishes a selection or
// cancels an editor can itself open a toolbar during its bubble phase.
document.addEventListener("pointerdown", (event) => {
  if (annotationToolbar && !annotationToolbar.element.contains(event.target as Node)) {
    removeAnnotationToolbar();
  }
}, { capture: true });
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !event.defaultPrevented && annotationToolbar) {
    event.preventDefault();
    removeAnnotationToolbar();
  }
});
document.addEventListener("selectionchange", () => {
  if (!annotationToolbar || annotationToolbar.element.contains(document.activeElement)) return;
  const selection = globalThis.getSelection();
  const active = selection?.rangeCount ? selection.getRangeAt(0) : null;
  const { range } = annotationToolbar.selection;
  if (!active || active.collapsed || active.startContainer !== range.startContainer || active.startOffset !== range.startOffset ||
      active.endContainer !== range.endContainer || active.endOffset !== range.endOffset) removeAnnotationToolbar();
});
globalThis.addEventListener("scroll", removeAnnotationToolbar, { capture: true, passive: true });
globalThis.addEventListener("resize", removeAnnotationToolbar);

globalThis.addEventListener("unload", () => {
  for (const url of objectUrls) {
    URL.revokeObjectURL(url);
  }
});

await loadReader();

async function switchServerProfile(profileId: string): Promise<void> {
  profileSwitchInProgress = true;
  serverProfileSelect.disabled = true;
  try {
    await setActiveServerProfile(profileId);
    globalThis.location.replace(chrome.runtime.getURL(itemsPagePath()));
  } catch (error) {
    profileSwitchInProgress = false;
    renderServerProfileOptions(serverProfileSelect, settings);
    feedback.show(error instanceof Error ? error.message : String(error), "danger");
  } finally {
    serverProfileSelect.disabled = false;
  }
}

async function reloadServerProfile(): Promise<void> {
  settings = await getSettings();
  client = createKnowledgeApiClient(settings, category);
  renderServerProfileOptions(serverProfileSelect, settings);
  if (profileSwitchInProgress) {
    profileSwitchInProgress = false;
    return;
  }
  globalThis.location.replace(chrome.runtime.getURL(itemsPagePath()));
}

async function loadReader(): Promise<void> {
  const generation = ++readerLoadGeneration;
  readingProgressReady = false;
  showReaderPlaceholder("Loading document...");
  reparseButton.disabled = !itemId;
  exportButton.disabled = true;
  try {
    if (!itemId) {
      showReaderPlaceholder("Open the reader from a saved item.");
      exportButton.disabled = true;
      return;
    }

    currentReaderCacheScope = getReaderCacheScope(settings, category);
    currentReaderCacheKey = getReaderItemCacheKey(currentReaderCacheScope, itemId);
    currentProgressCacheKey = getReaderProgressCacheKey(currentReaderCacheScope, itemId);
    const [cachedItem, cachedProgress] = await Promise.all([
      getCachedReaderItem(currentReaderCacheKey),
      getCachedProgress(currentProgressCacheKey)
    ]);
    if (generation !== readerLoadGeneration) return;

    if (cachedItem) {
      currentMarkdown = cachedItem.markdown ?? "";
      readerEtag = cachedItem.etag;
      const displayProgress = preferredProgress(cachedItem.bootstrap, cachedProgress);
      await applyReaderBootstrap(cachedItem.bootstrap, displayProgress, displayProgress?.sectionId ?? undefined);
      if (generation !== readerLoadGeneration) return;
      showReaderCacheStatus("Showing saved copy · checking for updates…");
    } else {
      showReaderCacheStatus("Connecting to library…");
    }
    if (cachedProgress?.dirty) {
      pendingReadingProgress = { itemId, sectionId: cachedProgress.progress?.sectionId ?? null };
      void syncPendingReadingProgress();
    }
    await revalidateReaderBootstrap(generation, cachedItem?.etag);
  } catch (error) {
    if (generation !== readerLoadGeneration) return;
    if (currentReaderBootstrap) {
      showReaderCacheStatus("Offline · showing saved copy");
      return;
    }
    readingProgressReady = false;
    showReaderPlaceholder(error instanceof Error ? error.message : String(error));
    showReaderCacheStatus("Could not load this item.");
    exportButton.disabled = true;
  } finally {
    if (generation === readerLoadGeneration && annotationJumpPending) {
      annotationJumpPending = false;
      if (!readerUserInteracted && !annotationJumpFound && currentDocument) {
        feedback.show("The original annotation location is unavailable.", "warning");
      }
    }
  }
}

function preferredProgress(
  bootstrap: ReaderBootstrapResult,
  cached: CachedReadingProgress | undefined
): ReadingProgressSnapshot | null {
  const remote = bootstrap.item.readingProgress ?? null;
  if (!cached) return remote;
  if (cached.dirty) return cached.progress;
  if (!cached.progress) return remote;
  return cached.progress.revision > (remote?.revision ?? 0) ? cached.progress : remote;
}

async function cacheCleanProgress(progress: ReadingProgressSnapshot | null): Promise<void> {
  if (!currentProgressCacheKey) return;
  await putCachedProgress({
    key: currentProgressCacheKey,
    progress,
    dirty: false,
    savedAt: Date.now(),
    lastAccessedAt: Date.now()
  });
}

function persistReaderSnapshot(): Promise<void> {
  if (!currentReaderBootstrap) return Promise.resolve();
  return putCachedReaderItem({
    key: currentReaderCacheKey, bootstrap: currentReaderBootstrap, etag: readerEtag,
    markdown: currentMarkdown || undefined, cachedAt: Date.now(), lastAccessedAt: Date.now()
  });
}

async function revalidateReaderBootstrap(generation: number, etag?: string, signal?: AbortSignal): Promise<void> {
  const sequence = ++snapshotSequence;
  const current = () => generation === readerLoadGeneration && !signal?.aborted;
  const response = await client.readerBootstrap(currentItemId, etag, signal).catch(error => {
    if (!current()) return;
    if (!(error instanceof Error && error.message.startsWith("404") && error.message.includes("item_not_found"))) throw error;
    stopReaderSubscription();
    currentDocument = currentReaderBootstrap = currentItem = undefined;
    currentDocId = currentMarkdown = "";
    readingProgressReady = false;
    activeAnnotationEditorClose?.("cancel");
    applyAnnotations([]);
    outlineOutput.replaceChildren();
    reparseButton.disabled = exportButton.disabled = true;
    showReaderPlaceholder("This item was removed from the library.");
    showReaderCacheStatus("");
    void deleteCachedReaderItem(currentReaderCacheKey);
  });
  if (!current() || !response) return;
  if (response.notModified) {
    hasLiveAnnotations = true;
    showReaderCacheStatus("");
    return;
  }
  const bootstrap = response.data;
  if (!bootstrap) throw new Error("Reader bootstrap returned no document data.");
  const localProgress = await getCachedProgress(currentProgressCacheKey);
  if (!current()) return;
  const progress = preferredProgress(bootstrap, localProgress);
  const nextDocId = bootstrap.documentId ?? bootstrap.document?.doc_id ?? "";
  const previousDocId = currentDocId;
  const previousScrollTop = readerUserInteracted && previousDocId === nextDocId ? globalThis.scrollY : undefined;
  const restoreSection = readerUserInteracted ? currentVisibleSectionId() ?? lastLocalReadingSectionId : progress?.sectionId;
  readerEtag = response.etag;
  if (sequence < appliedAnnotationSequence && previousDocId === nextDocId && currentReaderBootstrap) {
    bootstrap.annotations = currentReaderBootstrap.annotations;
    readerEtag = undefined;
  } else {
    appliedAnnotationSequence = sequence;
  }
  if (previousDocId !== nextDocId) currentMarkdown = "";
  if (!localProgress?.dirty) void cacheCleanProgress(bootstrap.item.readingProgress ?? null);
  const render = applyReaderBootstrap(bootstrap, progress, restoreSection ?? undefined);
  await Promise.all([render, persistReaderSnapshot()]);
  if (generation !== readerLoadGeneration) return;
  hasLiveAnnotations = true;
  if (previousScrollTop !== undefined) globalThis.scrollTo({ top: previousScrollTop, behavior: "instant" });
  showReaderCacheStatus("");
}

function reloadActiveDocument(signal?: AbortSignal): Promise<void> {
  if (documentReload) return documentReload;
  const request = revalidateReaderBootstrap(++readerLoadGeneration, undefined, signal);
  documentReload = request;
  return request.finally(() => { if (documentReload === request) documentReload = undefined; });
}

async function applyReaderBootstrap(
  bootstrap: ReaderBootstrapResult,
  displayProgress: ReadingProgressSnapshot | null,
  restoreSectionId?: string
): Promise<void> {
  const generation = readerLoadGeneration;
  const previousDocId = currentDocId;
  currentReaderBootstrap = bootstrap;
  currentItem = bootstrap.item;
  currentItemId = bootstrap.item.itemId;
  currentRawdoc = bootstrap.rawdoc;
  currentDocument = bootstrap.document;
  currentDocId = bootstrap.documentId ?? bootstrap.document?.doc_id ?? "";
  if (previousDocId && previousDocId !== currentDocId) activeAnnotationEditorClose?.("cancel");
  syncReaderSubscription();
  collectionIdsForCurrentItem = bootstrap.collectionIds ?? [];
  currentItem.readingProgress = displayProgress;
  lastPersistedReadingSectionId = bootstrap.item.readingProgress?.sectionId ?? null;
  readingProgressRevision = bootstrap.item.readingProgress?.revision ?? 0;
  lastLocalReadingSectionId = displayProgress?.sectionId ?? null;
  reparseButton.disabled = currentItem.sourceType !== "epub" && currentItem.sourceType !== "markdown";
  reparseButton.textContent = isGitHubRawdoc(currentRawdoc) ? "Refresh" : "Reparse";
  setRefreshUpdateAvailable(false);
  if (currentRawdoc && isGitHubRawdoc(currentRawdoc)) {
    void checkGitHubUpdateAvailability(currentItemId, currentRawdoc);
  }

  if (!currentDocument) {
    renderMetadata(currentItem, undefined, currentRawdoc);
    showReaderPlaceholder("This item has no parsed document yet. Reparse it from this page or the item list.");
    exportButton.disabled = true;
    translationBundle = undefined;
    if (bootstrap.outline) renderOutline(bootstrap.outline);
    else outlineOutput.replaceChildren();
    readingProgressReady = false;
    applyAnnotations([]);
    return;
  }

  renderMetadata(currentItem, currentDocument, currentRawdoc);
  const annotations = currentReaderBootstrap?.annotations ?? [];
  const targetAnnotation = annotationJumpPending && !readerUserInteracted
    ? annotations.find(annotation => annotation.annotation_id === requestedAnnotationId && !annotation.orphaned)
    : undefined;
  const targetSection = targetAnnotation && currentDocument.sections.some(section => section.section_id === targetAnnotation.section_id)
    ? targetAnnotation.section_id : undefined;
  await renderReaderDocument(currentDocument, targetSection ? undefined : restoreSectionId);
  if (generation !== readerLoadGeneration) return;
  if (bootstrap.outline) renderOutline(bootstrap.outline);
  else outlineOutput.replaceChildren(documentCreate("span", "No outline available"));
  applyAnnotations(currentReaderBootstrap?.annotations ?? []);
  exportButton.disabled = false;
  applyTranslations();
  if (annotationJumpPending && !readerUserInteracted) {
    annotationJumpFound = Boolean(targetSection && revealAnnotationSource(targetSection));
  }
  readingActivityCapture?.start();
  void loadCollectionContext(collectionIdsForCurrentItem);
}

function revealAnnotationSource(sectionId: string): boolean {
  const mark = requestedAnnotationId && contentOutput.querySelector<HTMLElement>(
    `mark[data-annotation-id="${cssEscape(requestedAnnotationId)}"]`
  );
  const target = mark || sectionElementIndex.get(sectionId);
  if (!target) return false;
  readingActivityCapture?.suppressForJump();
  target.scrollIntoView({ block: "center", behavior: "instant" });
  target.classList.add("annotation-source-focus");
  globalThis.setTimeout(() => target.classList.remove("annotation-source-focus"), 2400);
  return true;
}

function showReaderCacheStatus(message: string): void {
  if (readerStatusTimer !== undefined) globalThis.clearTimeout(readerStatusTimer);
  readerCacheStatus.textContent = message;
  readerCacheStatus.hidden = !message;
  if (message === "") return;
  if (message.startsWith("Showing saved copy") || message === "Offline · showing saved copy") {
    readerStatusTimer = globalThis.setTimeout(() => {
      readerCacheStatus.hidden = true;
      readerStatusTimer = undefined;
    }, message.startsWith("Showing saved copy") ? 5000 : 8000);
  }
}

async function renderReaderDocument(documentModel: KnowledgeDocument, restoreSectionId?: string): Promise<void> {
  const generation = readerLoadGeneration;
  let capture = readingActivityCapture;
  if (capture?.subject.docId === documentModel.doc_id && capture.subject.itemId === currentItemId) {
    capture.rebind();
  } else {
    stopReadingActivity();
    capture = new ReadingActivityCapture(
      { category, itemId: currentItemId, docId: documentModel.doc_id }, contentOutput,
      (event) => void readingActivityQueue.record(event)
    );
    readingActivityCapture = capture;
  }
  readingProgressReady = false;
  if (readingProgressTimer !== undefined) {
    globalThis.clearTimeout(readingProgressTimer);
    readingProgressTimer = undefined;
  }
  for (const url of objectUrls) URL.revokeObjectURL(url);
  objectUrls.clear();

  await renderDocument(documentModel, contentOutput, {
    resolveAsset: async (assetId) => {
      const cacheKey = `${currentReaderCacheScope}|asset|${assetId}`;
      const cached = await getCachedAsset(cacheKey);
      if (cached) return URL.createObjectURL(cached);
      const blob = await loadAssetWithRetry(assetId);
      void putCachedAsset(cacheKey, blob);
      return URL.createObjectURL(blob);
    },
    resolveAssetUrl: (sourceUrl) => client.githubAssetBlobUrl(sourceUrl),
    registerObjectUrl: (url) => objectUrls.add(url),
    onSourceSection: (section, index, blocks) => capture.register(section, index, blocks),
    onDiagnostic: (diagnostic) => console.warn("[Reader] section diagnostic", diagnostic)
  });
  if (generation !== readerLoadGeneration) return;
  currentDocId = documentModel.doc_id;
  sectionElementIndex = buildSectionElementIndex(contentOutput);
  contentSectionIds = collectSectionIds(contentOutput);

  if (!restoreSectionId) {
    readingProgressReady = true;
    return;
  }

  const target = sectionElementIndex.get(restoreSectionId);
  if (!target) {
    void persistReadingProgress(null);
    readingProgressReady = true;
    return;
  }

  await new Promise<void>((resolve) => globalThis.requestAnimationFrame(() => resolve()));
  if (generation !== readerLoadGeneration) return;
  const targetTop = target.getBoundingClientRect().top + globalThis.scrollY - 140;
  globalThis.scrollTo({ top: Math.max(0, targetTop), behavior: "instant" });
  if (restoreSectionId !== lastPersistedReadingSectionId) {
    void persistReadingProgress(restoreSectionId);
  }
  readingProgressReady = true;
}

async function loadAssetWithRetry(assetId: string): Promise<Blob> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await client.assetBlob(assetId);
    } catch (error) {
      lastError = error;
      if (attempt < 2) await new Promise((resolve) => globalThis.setTimeout(resolve, 700 * (attempt + 1)));
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Could not load image asset.");
}

function scheduleReadingProgressSave(): void {
  if (!readingProgressReady || !currentItemId || !readerUserInteracted) return;
  if (readingProgressTimer !== undefined) globalThis.clearTimeout(readingProgressTimer);
  readingProgressTimer = globalThis.setTimeout(() => {
    readingProgressTimer = undefined;
    const sectionId = currentVisibleSectionId();
    if (sectionId === lastLocalReadingSectionId) return;
    void persistReadingProgress(sectionId);
  }, 500);
}

function persistReadingProgress(sectionId: string | null): Promise<void> {
  const itemId = currentItemId;
  if (!itemId || itemId !== currentItemId || sectionId === lastLocalReadingSectionId) return Promise.resolve();
  lastLocalReadingSectionId = sectionId;
  pendingReadingProgress = { itemId, sectionId };
  const progress: ReadingProgressSnapshot = {
    schemaVersion: 1,
    sectionId,
    updatedAt: new Date().toISOString(),
    revision: readingProgressRevision
  };
  if (currentItem?.itemId === itemId) currentItem.readingProgress = progress;
  const localRecord: CachedReadingProgress = {
    key: currentProgressCacheKey,
    progress,
    dirty: true,
    savedAt: Date.now(),
    lastAccessedAt: Date.now()
  };
  readingProgressWriteQueue = readingProgressWriteQueue.then(async () => {
    await putCachedProgress(localRecord);
    if (pendingReadingProgress?.itemId === itemId && pendingReadingProgress.sectionId === sectionId) {
      await syncPendingReadingProgress();
    }
  });
  return readingProgressWriteQueue;
}

async function syncPendingReadingProgress(): Promise<void> {
  if (progressSyncInFlight || !pendingReadingProgress || !currentProgressCacheKey) return;
  if (!navigator.onLine) {
    if (!progressRetryNoticeShown) {
      showReaderCacheStatus("Reading position saved on this device · sync pending");
      progressRetryNoticeShown = true;
    }
    scheduleProgressRetry();
    return;
  }
  progressSyncInFlight = true;
  try {
    let expectedRevision = readingProgressRevision;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const pending: { itemId: string; sectionId: string | null } | undefined = pendingReadingProgress;
      if (!pending || pending.itemId !== currentItemId) return;
      try {
        const result = await client.updateReadingProgress(pending.itemId, pending.sectionId, expectedRevision);
        readingProgressRevision = result.progress.revision;
        lastPersistedReadingSectionId = result.progress.sectionId;
        const activeItem = currentItem;
        if (activeItem?.itemId === pending.itemId) activeItem.readingProgress = result.progress;
        const queuedProgress = pendingReadingProgress;
        if (queuedProgress?.itemId === pending.itemId && queuedProgress.sectionId === pending.sectionId) {
          lastLocalReadingSectionId = pending.sectionId;
          pendingReadingProgress = undefined;
          progressRetryDelayMs = 2000;
          progressRetryNoticeShown = false;
          if (progressRetryTimer !== undefined) {
            globalThis.clearTimeout(progressRetryTimer);
            progressRetryTimer = undefined;
          }
          await cacheCleanProgress(result.progress);
          showReaderCacheStatus("");
          return;
        }
        expectedRevision = result.progress.revision;
      } catch (error) {
        if (!(error instanceof ReadingProgressConflictError)) throw error;

        const remote = error.currentProgress;
        const latestQueuedProgress = pendingReadingProgress;
        if (latestQueuedProgress?.itemId === pending.itemId && latestQueuedProgress.sectionId !== pending.sectionId) {
          expectedRevision = remote?.revision ?? 0;
          continue;
        }
        const remoteSectionId = remote?.sectionId ?? null;
        if (remoteSectionId === pending.sectionId) {
          applyReadingProgressSnapshot(pending.itemId, remote);
          pendingReadingProgress = undefined;
          progressRetryNoticeShown = false;
          if (progressRetryTimer !== undefined) {
            globalThis.clearTimeout(progressRetryTimer);
            progressRetryTimer = undefined;
          }
          await cacheCleanProgress(remote);
          return;
        }

        const localDescription = pending.sectionId ?? "the start of this document";
        const remoteDescription = remoteSectionId ?? "the start of this document";
        const keepLocal = globalThis.confirm(
          `Reading progress changed on another device.\n\nThis device: ${localDescription}\nServer: ${remoteDescription}\n\nKeep this device's position?`
        );
        if (!keepLocal) {
          applyReadingProgressSnapshot(pending.itemId, remote);
          pendingReadingProgress = undefined;
          lastLocalReadingSectionId = remoteSectionId;
          progressRetryNoticeShown = false;
          if (progressRetryTimer !== undefined) {
            globalThis.clearTimeout(progressRetryTimer);
            progressRetryTimer = undefined;
          }
          await cacheCleanProgress(remote);
          if (remoteSectionId) {
            const target = sectionElementIndex.get(remoteSectionId);
            if (target) {
              const targetTop = target.getBoundingClientRect().top + globalThis.scrollY - 140;
              globalThis.scrollTo({ top: Math.max(0, targetTop), behavior: "instant" });
            } else {
              globalThis.scrollTo({ top: 0, behavior: "instant" });
              feedback.show("The server reading position is not in this document.", "warning");
            }
          } else {
            globalThis.scrollTo({ top: 0, behavior: "instant" });
          }
          return;
        }
        expectedRevision = remote?.revision ?? 0;
      }
    }
    scheduleProgressRetry();
  } catch (error) {
    console.warn("[Reader] could not sync reading progress", error);
    if (!progressRetryNoticeShown) {
      showReaderCacheStatus("Reading position saved on this device · sync pending");
      progressRetryNoticeShown = true;
    }
    scheduleProgressRetry();
  } finally {
    progressSyncInFlight = false;
  }
}

function scheduleProgressRetry(): void {
  if (progressRetryTimer !== undefined || !pendingReadingProgress) return;
  const delay = progressRetryDelayMs;
  progressRetryDelayMs = Math.min(progressRetryDelayMs * 2, 60_000);
  progressRetryTimer = globalThis.setTimeout(() => {
    progressRetryTimer = undefined;
    void syncPendingReadingProgress();
  }, delay);
}

function applyReadingProgressSnapshot(itemId: string, progress: ReadingProgressSnapshot | null): void {
  lastPersistedReadingSectionId = progress?.sectionId ?? null;
  readingProgressRevision = progress?.revision ?? 0;
  if (currentItem?.itemId === itemId) currentItem.readingProgress = progress;
}

async function reparseCurrentItem(value: string): Promise<void> {
  reparseButton.disabled = true;
  feedback.show("Reparsing item...", "neutral", null);
  try {
    const result = await client.reparseItem(value);
    await reloadActiveDocument();
    const warnings = (result as unknown as Record<string, unknown>).annotationWarnings as
      | { orphanedCount: number; orphanedAnnotations: Array<{ annotation_id: string; type: string; section_id: string; text_ref?: string; label?: string }> }
      | undefined;
    if (warnings?.orphanedCount) {
      showAnnotationOrphanWarning(warnings);
    }
    feedback.show("Item reparsed.", "success");
  } catch (error) {
    feedback.show(error instanceof Error ? error.message : String(error), "danger");
  } finally {
    reparseButton.disabled = false;
    }
}

async function refreshCurrentItem(value: string): Promise<void> {
  updateCheckGeneration += 1;
  reparseButton.disabled = true;
  feedback.show("Checking GitHub for updates...", "neutral", null);
  try {
    const result = await client.refreshItem(value);
    if (result.status === "up_to_date") {
      setRefreshUpdateAvailable(false);
      feedback.show(`GitHub Markdown is already up to date${result.commitSha ? ` (${result.commitSha.slice(0, 8)})` : ""}.`, "neutral");
      return;
    }
    if (result.status === "remote_deleted") {
      setRefreshUpdateAvailable(false);
      feedback.show("The GitHub Markdown file was deleted remotely. The local copy is kept.", "warning");
      return;
    }
    if (!result.knowledgeItem || !result.document) {
      throw new Error("GitHub refresh returned no updated document");
    }
    await reloadActiveDocument();
    feedback.show(`GitHub Markdown refreshed${result.commitSha ? ` to ${result.commitSha.slice(0, 8)}` : ""}.`, "success");
  } catch (error) {
    feedback.show(error instanceof Error ? error.message : String(error), "danger");
  } finally {
    reparseButton.disabled = false;
    }
}

async function checkGitHubUpdateAvailability(value: string, expectedRawdoc: RawDoc): Promise<void> {
  const generation = ++updateCheckGeneration;
  try {
    const result = await client.checkItemUpdateStatus(value);
    if (generation !== updateCheckGeneration || currentItemId !== value || currentRawdoc !== expectedRawdoc) return;
    if (result.status !== "unavailable") {
      setRefreshUpdateAvailable(result.status === "update_available");
    }
  } catch (error) {
    console.warn("[Reader] GitHub update check failed", error);
  }
}

function setRefreshUpdateAvailable(available: boolean): void {
  if (!available || !isGitHubRawdoc(currentRawdoc)) {
    delete reparseButton.dataset.updateAvailable;
    reparseButton.removeAttribute("title");
    reparseButton.removeAttribute("aria-label");
    return;
  }
  reparseButton.dataset.updateAvailable = "true";
  reparseButton.title = "GitHub Markdown update available";
  reparseButton.setAttribute("aria-label", "Refresh; GitHub Markdown update available");
}

function renderMetadata(item: KnowledgeItem | undefined, document: KnowledgeDocument | undefined, rawdoc?: RawDoc): void {
  const title = document?.meta.title || item?.title || item?.subtitle || item?.itemId || "Knowledge Reader";
  titleOutput.textContent = title;
  kickerOutput.textContent = isGitHubRawdoc(rawdoc)
    ? "GITHUB MARKDOWN reader"
    : item?.sourceType ? `${item.sourceType.toUpperCase()} reader` : "Document reader";
  metaOutput.replaceChildren();
  if (rawdoc && isGitHubRawdoc(rawdoc)) {
    appendGitHubMetadata(rawdoc);
  }
  readerSourceOutput.textContent = sourceSummary(item, document);
  readerStateOutput.textContent = item?.state === "parsed"
    ? "Reader Ready"
    : item?.state === "captured"
      ? "Captured"
      : document
        ? "Document Loaded"
        : "Waiting";
  const metaItems = [
    item?.creators.length ? item.creators.join(", ") : document?.meta.authors?.join(", "),
    document?.meta.language || item?.language,
    item?.state,
    item?.updatedAt ? `Updated ${formatDate(item.updatedAt)}` : document?.meta.ingested_at
      ? `Ingested ${formatDate(document.meta.ingested_at)}`
      : undefined,
    item?.tags.length ? item.tags.join(", ") : document?.meta.tags?.join(", ")
  ].filter((value): value is string => Boolean(value));

  for (const value of metaItems) {
    const span = documentCreate("span", value);
    metaOutput.append(span);
  }
}

function appendGitHubMetadata(rawdoc: RawDoc): void {
  const metadata = rawdoc.metadata as Record<string, unknown>;
  const owner = stringValue(metadata.owner);
  const repo = stringValue(metadata.repo);
  const ref = stringValue(metadata.ref);
  const path = stringValue(metadata.path);
  const commitSha = stringValue(metadata.commitSha);
  if (!owner || !repo || !ref || !path || !commitSha) return;

  metaOutput.append(metadataLink("Repository", `${owner}/${repo}`, `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`));
  metaOutput.append(metadataLink("Ref", ref, `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tree/${encodeURIComponent(commitSha)}`));
  metaOutput.append(metadataLink("Path", path, `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/blob/${encodeURIComponent(commitSha)}/${encodePath(path)}`));
  metaOutput.append(metadataLink("Commit", commitSha.slice(0, 8), `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commit/${encodeURIComponent(commitSha)}`));
  const synced = stringValue(metadata.lastSyncedAt) ?? stringValue(metadata.lastCheckedAt);
  if (synced) metaOutput.append(documentCreate("span", `Last synced ${formatDate(synced)}`));
}

function metadataLink(label: string, value: string, href: string): HTMLElement {
  const span = document.createElement("span");
  const link = document.createElement("a");
  link.href = href;
  link.target = "_blank";
  link.rel = "noreferrer";
  link.textContent = `${label}: ${value}`;
  span.append(link);
  return span;
}

function isGitHubRawdoc(rawdoc: RawDoc | undefined): boolean {
  return rawdoc?.metadata?.provider === "github";
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function encodePath(path: string): string {
  return path.split("/").map((part) => encodeURIComponent(part)).join("/");
}

interface OutlineNode {
  entry: DocumentOutlineEntry;
  children: OutlineNode[];
}

interface OutlineAncestor {
  toggle: HTMLButtonElement;
  list: HTMLElement;
}

function buildOutlineTree(entries: DocumentOutlineEntry[]): OutlineNode[] {
  const root: OutlineNode[] = [];
  const stack: OutlineNode[] = [];

  for (const entry of entries) {
    const node: OutlineNode = { entry, children: [] };
    while (stack.length > 0 && stack[stack.length - 1].entry.level >= entry.level) stack.pop();
    if (stack.length === 0) root.push(node);
    else stack[stack.length - 1].children.push(node);
    stack.push(node);
  }

  return root;
}

function renderOutlineTree(
  nodes: OutlineNode[],
  parentElement: HTMLElement,
  depth: number = 0,
  ancestors: OutlineAncestor[] = []
): void {
  const list = document.createElement("ul");
  list.className = "outline-tree";

  for (const node of nodes) {
    const li = document.createElement("li");
    li.className = "outline-item";

    const target = node.entry.target;
    if (node.entry.targetAvailable && hasOutlineTarget(target)) {
      const link = document.createElement("a");
      link.href = "#";
      link.textContent = node.entry.title;
      link.className = `outline-link depth-${Math.min(depth, 2)}`;
      link.dataset.outlineTarget = target;
      if (target !== "top") {
        outlineTargets.add(target);
        outlineLinkByTarget.set(target, link);
        outlineAncestorsByTarget.set(target, [...ancestors]);
      }
      link.addEventListener("click", (event) => {
        event.preventDefault();
        outlineSyncSuppressedUntil = performance.now() + 800;
        setActiveOutlineTarget(target === "top" ? null : target);
        scrollToOutlineTarget(target);
      });
      li.append(link);
    } else {
      const label = document.createElement("span");
      label.textContent = node.entry.title;
      label.className = `outline-link outline-link-disabled depth-${Math.min(depth, 2)}`;
      label.title = "This section is not present in the current document.";
      label.setAttribute("aria-disabled", "true");
      li.append(label);
    }

    if (node.children.length > 0) {
      const childList = document.createElement("ul");
      childList.className = "outline-tree";

      const toggle = document.createElement("button");
      toggle.className = "outline-toggle";
      toggle.textContent = "▾";
      toggle.dataset.expanded = "true";
      toggle.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const expanded = toggle.dataset.expanded === "true";
        toggle.dataset.expanded = expanded ? "false" : "true";
        toggle.textContent = expanded ? "▸" : "▾";
        childList.hidden = expanded;
      });

      renderOutlineTree(node.children, childList, depth + 1, [...ancestors, { toggle, list: childList }]);
      li.prepend(toggle);
      li.append(childList);
    }

    list.append(li);
  }

  parentElement.append(list);
}

function hasOutlineTarget(target: string): boolean {
  if (target === "top") return true;
  return sectionElementIndex.has(target);
}

function scrollToOutlineTarget(target: string): void {
  readingActivityCapture?.suppressForJump();
  if (target === "top") {
    globalThis.scrollTo({ top: 0, behavior: "smooth" });
    return;
  }
  const element = sectionElementIndex.get(target) ??
    Array.from(contentOutput.querySelectorAll<HTMLElement>("[data-section-id]"))
      .find((candidate) => candidate.dataset.sectionId === target);
  if (!element) return;
  const targetTop = element.getBoundingClientRect().top + globalThis.scrollY - 140;
  globalThis.scrollTo({ top: Math.max(0, targetTop), behavior: "smooth" });
  flashSection(element);
}

function flashSection(element: HTMLElement): void {
  for (const stale of Array.from(contentOutput.querySelectorAll(".outline-target-flash"))) {
    stale.classList.remove("outline-target-flash");
  }
  if (sectionFlashTimer !== undefined) globalThis.clearTimeout(sectionFlashTimer);
  // Force a reflow so clicking the same entry again restarts the animation.
  void element.offsetWidth;
  element.classList.add("outline-target-flash");
  sectionFlashTimer = globalThis.setTimeout(() => {
    element.classList.remove("outline-target-flash");
    sectionFlashTimer = undefined;
  }, 1800);
}

function scheduleOutlineSync(): void {
  if (outlineSyncFrame !== null) return;
  outlineSyncFrame = globalThis.requestAnimationFrame(() => {
    outlineSyncFrame = null;
    syncOutlineToReadingPosition();
  });
}

function syncOutlineToReadingPosition(): void {
  if (outlineTargets.size === 0) return;
  if (performance.now() < outlineSyncSuppressedUntil) return;
  const sectionId = currentVisibleSectionId();
  setActiveOutlineTarget(nearestOutlineTarget(contentSectionIds, outlineTargets, sectionId));
}

function setActiveOutlineTarget(target: string | null): void {
  if (target === activeOutlineTarget) return;
  activeOutlineTarget = target;
  for (const [sectionId, link] of outlineLinkByTarget) {
    const active = sectionId === target;
    link.classList.toggle("outline-link-active", active);
    if (active) link.setAttribute("aria-current", "true");
    else link.removeAttribute("aria-current");
  }
  if (target) {
    const link = outlineLinkByTarget.get(target);
    if (link) revealOutlineLink(target, link);
  }
}

function revealOutlineLink(target: string, link: HTMLAnchorElement): void {
  for (const ancestor of outlineAncestorsByTarget.get(target) ?? []) {
    if (!ancestor.list.hidden) continue;
    ancestor.list.hidden = false;
    ancestor.toggle.dataset.expanded = "true";
    ancestor.toggle.textContent = "▾";
  }

  const panel = outlineOutput.closest(".outline-panel") as HTMLElement | null;
  if (!panel) return;
  const panelRect = panel.getBoundingClientRect();
  const linkRect = link.getBoundingClientRect();
  if (linkRect.top < panelRect.top + 8) {
    panel.scrollTop += linkRect.top - panelRect.top - 8;
  } else if (linkRect.bottom > panelRect.bottom - 8) {
    panel.scrollTop += linkRect.bottom - panelRect.bottom + 8;
  }
}

function renderOutline(outline: DocumentOutlineResult): void {
  outlineOutput.replaceChildren();
  outlineTargets = new Set();
  outlineLinkByTarget = new Map();
  outlineAncestorsByTarget = new Map();
  activeOutlineTarget = null;
  if (outline.entries.length === 0) {
    outlineOutput.append(documentCreate("span", "No headings"));
    return;
  }

  const tree = buildOutlineTree(outline.entries);
  renderOutlineTree(tree, outlineOutput);
  outlineCollapseToggle.dataset.collapsed = "false";
  outlineCollapseToggle.textContent = "Collapse all";
  syncOutlineToReadingPosition();
}

function showReaderPlaceholder(message: string): void {
  stopReadingActivity();
  contentOutput.replaceChildren(messageNode(message));
  outlineOutput.replaceChildren();
}

function stopReadingActivity(): void {
  readingActivityCapture?.dispose();
  readingActivityCapture = undefined;
}

function messageNode(message: string): HTMLElement {
  const node = document.createElement("div");
  node.className = "message-state";
  node.textContent = message;
  return node;
}

function documentCreate(tagName: "span" | "div", text: string): HTMLElement {
  const node = document.createElement(tagName);
  node.textContent = text;
  return node;
}

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function mustGet<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) {
    throw new Error(`Missing element #${id}`);
  }
  return element as T;
}

function stopReaderSubscription(): void {
  stopSubscription?.();
  stopSubscription = undefined;
  subscriptionKey = "";
  hasLiveAnnotations = false;
  hasLiveTranslation = false;
  feedback.resetScope();
  ++translationLoadGeneration;
  translationBundle = undefined;
  translationCacheEtag = undefined;
  removeTranslationsFromContent();
}

function syncReaderSubscription(): void {
  const key = currentDocument
    ? JSON.stringify([currentReaderCacheScope, currentItemId, currentDocId, translationTargetLang]) : "";
  if (key === subscriptionKey) return;
  stopReaderSubscription();
  if (!key) return;
  subscriptionKey = key;
  translationEndpointAvailable = true;
  translationCacheKey = getReaderTranslationCacheKey(currentReaderCacheScope, currentItemId, translationTargetLang);
  translationCacheReady = restoreCachedTranslation(translationLoadGeneration);
  stopSubscription = subscribeToChanges({
    settings, category, docId: currentDocId, targetLang: translationTargetLang,
    refresh: {
      annotations: (_, signal) => refreshReaderAnnotations(signal),
      translations: (_, signal) => refreshReaderTranslation(signal)
    },
    onReady: topics => {
      translationEndpointAvailable = topics.has("translations");
      if (!translationEndpointAvailable) {
        ++translationLoadGeneration;
        const previous = translationBundle;
        translationBundle = undefined;
        translationCacheEtag = undefined;
        applyTranslations();
        if (hasLiveTranslation && previous) feedback.record(translationSnapshot(previous), new Map());
        hasLiveTranslation = true;
      }
    }
  });
}

async function refreshReaderAnnotations(signal?: AbortSignal): Promise<void> {
  const sequence = ++snapshotSequence;
  const key = subscriptionKey;
  const result = await client.itemAnnotations(currentItemId, signal).catch(error => {
    if (error instanceof Error && error.message.startsWith("404") && error.message.includes("item_not_found")) return null;
    throw error;
  });
  if (signal?.aborted || key !== subscriptionKey || sequence < appliedAnnotationSequence) return;
  if (!result || result.doc_id !== currentDocId) return reloadActiveDocument(signal);
  appliedAnnotationSequence = sequence;
  if (!currentReaderBootstrap) return;
  const announce = hasLiveAnnotations;
  hasLiveAnnotations = true;
  if (JSON.stringify(currentReaderBootstrap.annotations) === JSON.stringify(result.annotations)) return;
  const previous = currentAnnotations;
  currentReaderBootstrap = { ...currentReaderBootstrap, annotations: result.annotations };
  readerEtag = undefined;
  applyAnnotations(result.annotations);
  if (announce) feedback.record(annotationSnapshot(previous), annotationSnapshot(currentAnnotations));
  await persistReaderSnapshot();
}

function saveReaderAnnotation(annotation: Annotation, expectedUpdatedAt?: string) {
  return feedback.localWrite([annotation], () => client.saveItemAnnotation(currentItemId, annotation, expectedUpdatedAt));
}

async function readAfterAnnotationWrite(): Promise<void> {
  try {
    await refreshReaderAnnotations();
  } catch {
    showReaderCacheStatus("Could not refresh annotations · showing the last copy");
  }
}

function applyAnnotations(annotations: Annotation[]): void {
  currentAnnotations = annotations.filter((annotation) => !annotation.orphaned);
  readerAnnotationCountOutput.textContent = String(currentAnnotations.length);
  applyHighlightOverlays(contentOutput, currentAnnotations);
  renderAnnotationSidebar();
  checkAnnotationEditor?.();
}

function readCollapsedTranslationParts(): Set<string> {
  try {
    const raw = globalThis.localStorage.getItem("ks:translation-collapsed");
    const value = raw ? JSON.parse(raw) as unknown : [];
    return new Set(Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []);
  } catch {
    return new Set();
  }
}

function rememberTranslationCollapsed(partId: string, collapsed: boolean): void {
  if (collapsed) collapsedTranslationParts.add(partId);
  else collapsedTranslationParts.delete(partId);
  try {
    globalThis.localStorage.setItem("ks:translation-collapsed", JSON.stringify([...collapsedTranslationParts]));
  } catch {
    // Collapse state is a local convenience only.
  }
}

function translationLanguageLabel(targetLang: string): string {
  const labels: Record<string, string> = {
    "zh-cn": "中文",
    "zh-tw": "繁體中文",
    ja: "日本語",
    en: "English"
  };
  return labels[targetLang.toLowerCase()] ?? targetLang;
}

async function restoreCachedTranslation(generation: number): Promise<void> {
  const cached = await getCachedTranslation(translationCacheKey);
  if (generation !== translationLoadGeneration || !cached || cached.docId !== currentDocId) return;
  if (!cached.bundle.parts.every(part => typeof part.sourceChars === "number")) return;
  translationBundle = cached.bundle;
  translationCacheEtag = cached.etag;
  applyTranslations();
}

async function refreshReaderTranslation(signal: AbortSignal): Promise<void> {
  await translationCacheReady;
  if (signal.aborted || !translationEndpointAvailable) return;
  const generation = ++translationLoadGeneration;
  const current = () => !signal.aborted && generation === translationLoadGeneration;
  try {
    const response = await client.itemTranslations(currentItemId, translationTargetLang, translationCacheEtag, signal);
    if (!current()) return;
    if (response.notModified) {
      hasLiveTranslation = true;
      return;
    }
    const bundle = response.data;
    if (!bundle) throw new Error("Missing translation bundle.");
    if (bundle.docId !== currentDocId) return reloadActiveDocument(signal);
    if (bundle.targetLang.toLowerCase() !== translationTargetLang.toLowerCase()) return;
    const previous = translationBundle;
    translationBundle = bundle;
    translationCacheEtag = response.etag;
    applyTranslations();
    if (hasLiveTranslation) feedback.record(translationSnapshot(previous), translationSnapshot(bundle));
    hasLiveTranslation = true;
    showReaderCacheStatus("");
    await putCachedTranslation({
      key: translationCacheKey, docId: bundle.docId, targetLang: bundle.targetLang,
      etag: response.etag, bundle, cachedAt: Date.now(), lastAccessedAt: Date.now()
    });
  } catch (error) {
    if (!current()) return;
    if (error instanceof Error && error.message.startsWith("404")) {
      if (error.message.includes("no_document")) return reloadActiveDocument(signal);
      translationEndpointAvailable = false;
      translationBundle = undefined;
      translationCacheEtag = undefined;
      applyTranslations();
      return;
    }
    showReaderCacheStatus(translationBundle ? "Offline · 已缓存译文" : "Offline · 译文未缓存");
    throw error;
  }
}

function removeTranslationsFromContent(): void {
  for (const element of Array.from(contentOutput.querySelectorAll(".section-translation"))) {
    element.remove();
  }
}

function groupToTranslationPart(group: TranslationDisplayGroup): TranslationBundlePart {
  const first = group.parts[0];
  const last = group.parts[group.parts.length - 1];
  const blocks = group.parts.flatMap((part) => part.content?.blocks ?? []);
  return {
    partId: group.key,
    partIndex: first.partIndex,
    scopeSectionId: first.scopeSectionId,
    startSectionId: first.startSectionId,
    endSectionId: last.endSectionId,
    startSectionIndex: first.startSectionIndex,
    endSectionIndex: last.endSectionIndex,
    sectionIds: group.parts.flatMap((part) => part.sectionIds),
    sourceHash: first.sourceHash,
    sourceChars: group.sourceChars,
    status: group.parts.some((part) => part.status === "stale") ? "stale" : "done",
    origin: group.parts.some((part) => part.origin === "human") ? "human" : "ai",
    content: { v: 1, blocks },
    error: null,
    updatedAt: last.updatedAt
  };
}

function applyTranslations(): void {
  const sectionId = currentVisibleSectionId();
  const candidate = sectionId ? sectionElementIndex.get(sectionId) : undefined;
  const bounds = candidate?.getBoundingClientRect();
  const anchor = bounds && bounds.bottom > 0 && bounds.top < innerHeight ? candidate
    : Array.from(sectionElementIndex.values()).find(el => el.getBoundingClientRect().bottom > 0);
  const previousTop = anchor?.getBoundingClientRect().top;
  removeTranslationsFromContent();
  if (translationBundle) renderTranslationGroups(translationBundle);
  if (anchor && previousTop !== undefined && globalThis.scrollY > 0) {
    const offset = anchor.getBoundingClientRect().top - previousTop;
    if (offset) globalThis.scrollBy({ top: offset, behavior: "instant" });
  }
}

function renderTranslationGroups(bundle: TranslationBundleResponse): void {
  for (const group of groupTranslationParts(bundle.parts)) {
    const anchor = findSourceAnchor(group.anchorSectionId, group.anchorSectionIndex);
    if (!anchor) continue;
    const part = groupToTranslationPart(group);
    const element = renderTranslationPart(part, bundle.targetLang, {
      languageLabel: translationLanguageLabel(bundle.targetLang),
      collapsed: collapsedTranslationParts.has(group.key),
      onToggle: (collapsed) => rememberTranslationCollapsed(group.key, collapsed)
    });
    if (bundle.plan.stale || group.parts.some((entry) => entry.status === "stale")) {
      element.classList.add("is-stale");
    }
    anchor.insertAdjacentElement("afterend", element);
  }
}

function findSourceAnchor(sectionId: string, sectionIndex?: number): Element | null {
  if (sectionId.startsWith("idx:")) {
    const index = sectionId.slice(4);
    const elements = Array.from(contentOutput.querySelectorAll(`[data-section-index="${cssEscape(index)}"]`))
      .filter((element) => !element.closest(".section-translation"));
    return elements[elements.length - 1] ?? null;
  }
  const elements = Array.from(contentOutput.querySelectorAll(`[data-section-id="${cssEscape(sectionId)}"]`))
    .filter((element) => !element.closest(".section-translation"));
  if (elements.length > 0) return elements[elements.length - 1];
  if (sectionIndex != null) {
    const elements = Array.from(contentOutput.querySelectorAll(`[data-section-index="${sectionIndex}"]`))
      .filter((element) => !element.closest(".section-translation"));
    return elements[elements.length - 1] ?? null;
  }
  return null;
}

function cssEscape(value: string): string {
  return globalThis.CSS?.escape ? globalThis.CSS.escape(value) : value.replace(/["\\]/g, "\\$&");
}

function applyHighlightOverlays(container: HTMLElement, annotations: Annotation[]): void {
  clearHighlightOverlays(container);
  for (const anno of annotations) {
    if (anno.type !== "highlight" && anno.type !== "note" && anno.type !== "todo") continue;
    const textRef = annotationTextRef(anno);
    if (!textRef) continue;
    const elements = Array.from(container.querySelectorAll(`[data-section-id="${anno.section_id}"]`))
      .filter((element) => !element.closest(".section-translation"));
    for (const element of elements) {
      const applied = wrapTextInSection(element as HTMLElement, textRef, anno);
      if (applied) break;
    }
  }
}

function clearHighlightOverlays(container: HTMLElement): void {
  for (const mark of Array.from(container.querySelectorAll("mark.annotation-highlight"))) {
    const parent = mark.parentNode;
    if (!parent) continue;
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    mark.remove();
  }
}

function wrapTextInSection(
  element: HTMLElement,
  searchText: string,
  annotation: Annotation
): boolean {
  if (wrapTextInElement(element, searchText, annotation)) {
    return true;
  }

  const parts = searchText.split(/\r?\n/).map((part) => part.trim()).filter(Boolean);
  const listItems = Array.from(element.querySelectorAll("li")) as HTMLElement[];
  if (parts.length < 2 || listItems.length === 0) {
    return false;
  }

  const matches: Array<{ element: HTMLElement; text: string; offset: number }> = [];
  let itemIndex = 0;
  let itemOffset = 0;
  for (const part of parts) {
    let found = false;
    for (let index = itemIndex; index < listItems.length; index += 1) {
      const item = listItems[index];
      const text = item.textContent ?? "";
      const offset = text.indexOf(part, index === itemIndex ? itemOffset : 0);
      if (offset === -1) continue;
      matches.push({ element: item, text: part, offset });
      itemIndex = index;
      itemOffset = offset + part.length;
      found = true;
      break;
    }
    if (!found) {
      return false;
    }
  }

  return matches.every((match) =>
    wrapTextInElement(match.element, match.text, annotation, match.offset)
  );
}

function wrapTextInElement(
  element: HTMLElement,
  searchText: string,
  annotation: Annotation,
  searchStartOffset = 0
): boolean {
  const fullText = element.textContent ?? "";
  const offset = fullText.indexOf(searchText, searchStartOffset);
  if (offset === -1) return false;

  const range = document.createRange();
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let walkOffset = 0;
  let startNode: Text | null = null;
  let startNodeOffset = 0;
  let endNode: Text | null = null;
  let endNodeOffset = 0;

  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    const len = node.textContent?.length ?? 0;
    if (!startNode && walkOffset + len > offset) {
      startNode = node;
      startNodeOffset = offset - walkOffset;
    }
    if (!endNode && walkOffset + len >= offset + searchText.length) {
      endNode = node;
      endNodeOffset = offset + searchText.length - walkOffset;
      break;
    }
    walkOffset += len;
  }

  if (!startNode || !endNode) return false;

  try {
    range.setStart(startNode, startNodeOffset);
    range.setEnd(endNode, endNodeOffset);
  } catch {
    return false;
  }

  const mark = document.createElement("mark");
  mark.className = "annotation-highlight";
  mark.classList.add(`annotation-kind-${annotation.type}`);
  if (annotationHasNote(annotation)) mark.classList.add("has-note");
  if (annotation.type === "todo") {
    mark.classList.add("annotation-todo");
    if (annotation.status === "done") mark.classList.add("is-done");
    mark.title = annotation.status === "done" ? "Todo (done)" : "Todo (open)";
  }
  mark.dataset.annotationId = annotation.annotation_id;
  const color = annotation.type === "highlight" || annotation.type === "note"
    ? annotation.color ?? annotation.created_by?.color ?? null
    : null;
  if (color) mark.style.setProperty("--annotation-highlight-color", color);
  mark.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!annotationToolbar) openAnnotationEditorForAnnotation(annotation.annotation_id, mark);
  });

  try {
    range.surroundContents(mark);
  } catch {
    const fragment = range.extractContents();
    mark.append(fragment);
    range.insertNode(mark);
  }
  return true;
}

interface AnnotationEditorOptions {
  mode: "create" | "edit";
  kind: "highlight" | "note" | "todo";
  annotation?: Annotation;
  quote: string;
  sectionId: string;
  anchorElement?: HTMLElement;
  selection?: AnnotationSelection;
}

function openAnnotationEditorForAnnotation(annotationId: string, anchor: HTMLElement): void {
  const annotation = currentAnnotations.find((item) => item.annotation_id === annotationId);
  if (!annotation) return;
  if (annotation.type !== "highlight" && annotation.type !== "note" && annotation.type !== "todo") return;
  const openEditor = document.querySelector(".annotation-editor") as HTMLElement | null;
  if (openEditor?.dataset.annotationId === annotationId) {
    activeAnnotationEditorClose?.("cancel");
    return;
  }
  const kind: "highlight" | "note" | "todo" = annotation.type === "todo"
    ? "todo"
    : annotation.type === "note" || annotationHasNote(annotation)
      ? "note"
      : "highlight";
  openAnnotationEditor({
    mode: "edit",
    kind,
    annotation,
    quote: annotationTextRef(annotation) ?? "",
    sectionId: annotation.section_id,
    anchorElement: anchor
  });
}

function openAnnotationEditor(options: AnnotationEditorOptions): void {
  activeAnnotationEditorClose?.("cancel");
  const isEdit = options.mode === "edit" && !!options.annotation;
  const annotation = options.annotation;
  const draftKey = isEdit
    ? `${currentReaderCacheKey}:${currentDocId}:edit:${annotation!.annotation_id}`
    : `${currentReaderCacheKey}:${currentDocId}:create:${options.kind}:${options.sectionId}:${options.quote.slice(0, 80)}`;
  const draft = annotationDrafts.get(draftKey);
  const initialText = draft?.text ?? (annotation ? annotationNoteText(annotation) : "");
  const annotationColorValue = annotation && (annotation.type === "highlight" || annotation.type === "note")
    ? annotation.color ?? annotation.created_by?.color
    : undefined;
  let selectedColor = safeAnnotationColor(draft?.color)
    ?? safeAnnotationColor(annotationColorValue)
    ?? safeAnnotationColor(settings.annotatorColor)
    ?? ANNOTATION_COLOR_PRESETS[0];
  let todoStatus: "open" | "done" = draft?.status ?? (annotation?.type === "todo" ? annotation.status : "open");
  let closed = false;
  const { anchorElement, selection } = options;
  const kindLabel = annotationKindLabel(options.kind);

  const editor = document.createElement("div");
  editor.className = "annotation-editor";
  editor.dataset.annotationId = annotation?.annotation_id ?? "";
  editor.setAttribute("role", "dialog");
  editor.setAttribute("aria-label", isEdit ? "Edit annotation" : options.kind === "todo" ? "New todo" : "New note");
  editor.innerHTML = `
    <div class="annotation-editor-header">
      <span class="annotation-editor-title">
        <span class="annotation-editor-icon" aria-hidden="true">${annotationKindIcon(options.kind, todoStatus === "done")}</span>
        <span>${escapeHtml(isEdit ? kindLabel : `New ${kindLabel}`)}</span>
      </span>
      <button class="annotation-editor-close" type="button" aria-label="Close">&times;</button>
    </div>
    ${options.quote ? `<div class="annotation-editor-quote">${escapeHtml(options.quote)}</div>` : ""}
    ${options.kind === "todo" ? `<label class="annotation-editor-status"><input class="annotation-editor-done" type="checkbox"${todoStatus === "done" ? " checked" : ""} /> <span>Done</span></label>` : ""}
    <textarea class="annotation-editor-input" rows="4" placeholder="${options.kind === "todo" ? "What needs to be done?" : "Write a note..."}"></textarea>
    ${options.kind === "todo" ? "" : `<div class="annotation-editor-colors" role="group" aria-label="Highlight color"></div>`}
    <div class="annotation-editor-error" role="alert" hidden></div>
    <div class="annotation-editor-actions">
      ${isEdit ? `<button class="annotation-editor-delete" type="button">Delete</button>` : ""}
      <span class="annotation-editor-spacer"></span>
      <button class="annotation-editor-cancel" type="button">Cancel</button>
      <button class="annotation-editor-save" type="button">Save</button>
    </div>
  `;
  const textarea = editor.querySelector(".annotation-editor-input") as HTMLTextAreaElement;
  const errorEl = editor.querySelector(".annotation-editor-error") as HTMLElement;
  const saveBtn = editor.querySelector(".annotation-editor-save") as HTMLButtonElement;
  const cancelBtn = editor.querySelector(".annotation-editor-cancel") as HTMLButtonElement;
  const deleteBtn = editor.querySelector(".annotation-editor-delete") as HTMLButtonElement | null;
  const closeBtn = editor.querySelector(".annotation-editor-close") as HTMLButtonElement;
  const doneBox = editor.querySelector(".annotation-editor-done") as HTMLInputElement | null;
  textarea.value = initialText;

  const colorsEl = editor.querySelector(".annotation-editor-colors") as HTMLElement | null;
  if (colorsEl) {
    for (const color of ANNOTATION_COLOR_PRESETS) {
      const swatch = document.createElement("button");
      swatch.type = "button";
      swatch.className = "annotation-editor-swatch";
      swatch.dataset.color = color;
      swatch.style.background = color;
      swatch.setAttribute("aria-label", `Color ${color}`);
      swatch.setAttribute("aria-pressed", String(color === selectedColor));
      if (color === selectedColor) swatch.classList.add("active");
      swatch.addEventListener("click", () => {
        selectedColor = color;
        for (const other of Array.from(colorsEl.querySelectorAll<HTMLButtonElement>(".annotation-editor-swatch"))) {
          const active = other.dataset.color === color;
          other.classList.toggle("active", active);
          other.setAttribute("aria-pressed", String(active));
        }
      });
      colorsEl.append(swatch);
    }
  }

  const showError = (message: string): void => {
    errorEl.textContent = message;
    errorEl.hidden = false;
  };
  const clearError = (): void => {
    errorEl.hidden = true;
    errorEl.textContent = "";
  };

  const hasConflict = (): boolean => {
    if (!annotation) return false;
    const latest = currentAnnotations.find(entry => entry.annotation_id === annotation.annotation_id);
    if (latest === annotation || JSON.stringify(latest) === JSON.stringify(annotation)) return false;
    showError(latest
      ? "This annotation changed elsewhere. Reopen it to review the latest version. Your draft is kept."
      : "This annotation was deleted elsewhere. You can still copy your draft.");
    saveBtn.disabled = true;
    if (deleteBtn) deleteBtn.disabled = true;
    return true;
  };
  if (annotation && draft?.baseUpdatedAt && draft.baseUpdatedAt !== annotation.updated_at) {
    showError(`Your draft is from an earlier version. Current saved text: ${annotationNoteText(annotation)}`);
  }

  const position = (): void => {
    if (anchorElement?.isConnected) positionAnnotationPopover(editor, anchorElement.getBoundingClientRect());
    else if (selection && !selection.range.collapsed) positionAnnotationPopover(editor, selection.releaseRect());
  };

  const onDocumentClick = (event: MouseEvent): void => {
    const target = event.target as Node;
    if (editor.contains(target)) return;
    if (anchorElement && (target === anchorElement || anchorElement.contains(target))) return;
    cleanup("cancel", false);
  };

  const cleanup = (reason: "cancel" | "saved", restoreToolbar: boolean): void => {
    if (closed) return;
    closed = true;
    if (reason === "cancel") {
      annotationDrafts.set(draftKey, { text: textarea.value, color: selectedColor, status: todoStatus, baseUpdatedAt: annotation?.updated_at });
    }
    document.removeEventListener("click", onDocumentClick);
    globalThis.removeEventListener("scroll", position);
    globalThis.removeEventListener("resize", position);
    editor.remove();
    activeAnnotationEditorClose = null;
    checkAnnotationEditor = undefined;
    if (restoreToolbar && selection && isCurrentAnnotationSelection(selection)) {
      const { range, backward } = selection;
      globalThis.getSelection()?.setBaseAndExtent(
        backward ? range.endContainer : range.startContainer, backward ? range.endOffset : range.startOffset,
        backward ? range.startContainer : range.endContainer, backward ? range.startOffset : range.endOffset
      );
      showAnnotationToolbar(selection, options.kind);
    }
  };

  const save = async (): Promise<void> => {
    if (saveBtn.disabled || hasConflict()) return;
    clearError();
    const text = textarea.value.trim();
    if (options.kind !== "highlight" && !text) {
      showError("Please enter some text first.");
      textarea.focus();
      return;
    }
    if (!currentItemId || !currentDocId) {
      showError("The reader is not ready yet.");
      return;
    }
    const now = new Date().toISOString();
    const author = {
      name: settings.annotatorName,
      source: "extension" as const,
      color: settings.annotatorColor
    };
    let next: Annotation;
    if (isEdit && annotation) {
      if (annotation.type === "highlight") {
        next = {
          ...annotation,
          note: text || undefined,
          color: selectedColor,
          created_by: annotation.created_by ?? author,
          updated_at: now
        };
      } else if (annotation.type === "note") {
        next = {
          ...annotation,
          note: text,
          text_ref: annotation.text_ref ?? options.quote.slice(0, 500),
          color: selectedColor,
          created_by: annotation.created_by ?? author,
          updated_at: now
        };
      } else if (annotation.type === "todo") {
        next = {
          ...annotation,
          note: text,
          status: todoStatus,
          created_by: annotation.created_by ?? author,
          updated_at: now
        };
      } else {
        return;
      }
    } else if (options.kind === "todo") {
      next = {
        type: "todo",
        annotation_id: crypto.randomUUID(),
        doc_id: currentDocId,
        section_id: options.sectionId,
        note: text,
        text_ref: options.quote.slice(0, 500),
        status: todoStatus,
        created_by: author,
        created_at: now,
        updated_at: now
      };
    } else {
      next = {
        type: "note",
        annotation_id: crypto.randomUUID(),
        doc_id: currentDocId,
        section_id: options.sectionId,
        note: text,
        text_ref: options.quote.slice(0, 500),
        color: selectedColor,
        created_by: author,
        created_at: now,
        updated_at: now
      };
    }
    saveBtn.disabled = true;
    saveBtn.textContent = "Saving...";
    try {
      const result = await saveReaderAnnotation(next, annotation?.updated_at);
      if (!result.saved) {
        throw new Error("The server rejected this annotation (it may already exist).");
      }
      if (closed || next.doc_id !== currentDocId) return;
      annotationDrafts.delete(draftKey);
      cleanup("saved", false);
      await readAfterAnnotationWrite();
      feedback.show(isEdit ? "Annotation updated." : options.kind === "todo" ? "Todo saved." : "Note saved.", "success");
      globalThis.getSelection()?.removeAllRanges();
    } catch (error) {
      saveBtn.disabled = false;
      saveBtn.textContent = "Save";
      if (error instanceof Error && error.message.startsWith("412")) await readAfterAnnotationWrite();
      if (hasConflict()) return;
      showError(`Could not save. ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const removeAnnotation = async (): Promise<void> => {
    if (!isEdit || !annotation || hasConflict()) return;
    if (deleteBtn) deleteBtn.disabled = true;
    try {
      await feedback.localWrite([annotation.annotation_id], () =>
        client.deleteItemAnnotation(currentItemId, annotation.annotation_id, annotation.updated_at));
    } catch (error) {
      if (deleteBtn) deleteBtn.disabled = false;
      if (error instanceof Error && error.message.startsWith("412")) await readAfterAnnotationWrite();
      if (hasConflict()) return;
      showError(`Could not delete. ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (closed || annotation.doc_id !== currentDocId) return;
    const snapshot: Annotation = { ...annotation };
    annotationDrafts.delete(draftKey);
    cleanup("saved", false);
    await readAfterAnnotationWrite();
    feedback.show("Annotation deleted.", "neutral", 6000, {
      label: "Undo",
      onClick: () => { void restoreDeletedAnnotation(snapshot); }
    });
  };

  closeBtn.addEventListener("click", () => cleanup("cancel", true));
  cancelBtn.addEventListener("click", () => cleanup("cancel", true));
  saveBtn.addEventListener("click", () => { void save(); });
  deleteBtn?.addEventListener("click", () => { void removeAnnotation(); });
  doneBox?.addEventListener("change", () => {
    todoStatus = doneBox.checked ? "done" : "open";
    const iconEl = editor.querySelector(".annotation-editor-icon");
    if (iconEl) iconEl.textContent = annotationKindIcon(options.kind, todoStatus === "done");
  });
  editor.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      cleanup("cancel", true);
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      void save();
    }
  });

  document.body.append(editor);
  position();
  globalThis.addEventListener("scroll", position, { passive: true });
  globalThis.addEventListener("resize", position);
  globalThis.setTimeout(() => document.addEventListener("click", onDocumentClick), 0);
  activeAnnotationEditorClose = (reason) => cleanup(reason, false);
  checkAnnotationEditor = hasConflict;
  textarea.focus({ preventScroll: true });
  textarea.setSelectionRange(textarea.value.length, textarea.value.length);
}

async function restoreDeletedAnnotation(annotation: Annotation): Promise<void> {
  if (annotation.doc_id !== currentDocId) return;
  try {
    const result = await saveReaderAnnotation(annotation);
    if (!result.saved) {
      throw new Error("The server rejected the restore.");
    }
    await readAfterAnnotationWrite();
    feedback.show("Annotation restored.", "success");
  } catch (error) {
    feedback.show(`Could not restore. ${error instanceof Error ? error.message : String(error)}`, "danger");
  }
}

function showAnnotationOrphanWarning(
  warnings: { orphanedCount: number; orphanedAnnotations: Array<{ annotation_id: string; type: string; section_id: string; text_ref?: string; label?: string }> }
): void {
  const banner = document.createElement("div");
  banner.className = "annotation-orphan-warning";
  banner.textContent = `${warnings.orphanedCount} annotation(s) could not be matched to new sections. They have been preserved but may need review. `;
  const details = document.createElement("span");
  details.style.cursor = "pointer";
  details.style.textDecoration = "underline";
  details.textContent = "View details";
  details.addEventListener("click", () => {
    const list = warnings.orphanedAnnotations.map(
      (a) => `  - [${a.type}] ${a.text_ref ?? a.label ?? a.section_id}`
    ).join("\n");
    alert(`Orphaned annotations:\n${list}`);
  });
  banner.append(details);
  contentOutput.insertBefore(banner, contentOutput.firstChild);
}

function renderAnnotationSidebar(): void {
  const container = document.getElementById("annotation-sidebar");
  if (!container) return;
  container.replaceChildren();

  const total = currentAnnotations.length;
  const summary = document.createElement("div");
  summary.className = "annotation-summary";
  const annotLabel = documentCreate("div", "Document Notes");
  annotLabel.className = "annotation-count-label";
  const summaryCount = countByType(currentAnnotations);
  const summaryLine = total === 0
    ? "No highlights, notes, todos, or summaries yet."
    : `${total} annotation${total === 1 ? "" : "s"} in this document`;
  const detailLine = total === 0
    ? "Start by selecting text in the reader."
    : `${summaryCount.highlight} highlight${summaryCount.highlight === 1 ? "" : "s"} · ${summaryCount.note} note${summaryCount.note === 1 ? "" : "s"} · ${summaryCount.todo} todo${summaryCount.todo === 1 ? "" : "s"} · ${summaryCount.summary} summar${summaryCount.summary === 1 ? "y" : "ies"}`;
  const annotMeta = documentCreate("div", summaryLine);
  annotMeta.className = "annotation-summary-meta";
  const annotDetail = documentCreate("div", detailLine);
  annotDetail.className = "annotation-summary-detail";
  summary.append(annotLabel, annotMeta, annotDetail);

  if (total === 0) {
    const empty = documentCreate("div", "Select text to create your first highlight, note, or todo.");
    empty.className = "annotation-empty-state";
    container.append(summary, empty);
    return;
  }

  const types = ["highlight", "note", "todo", "summary"] as const;
  const filterBar = document.createElement("div");
  filterBar.className = "annotation-filter";
  for (const type of types) {
    const count = currentAnnotations.filter((annotation) => annotationKind(annotation) === type).length;
    if (count === 0) continue;
    const btn = document.createElement("button");
    btn.textContent = `${annotationKindLabel(type)} ${count}`;
    btn.className = "annotation-filter-btn";
    btn.classList.toggle("active", !hiddenAnnotationTypes.has(type));
    btn.title = `${count} ${type}(s)`;
    btn.addEventListener("click", () => {
      const visible = !btn.classList.contains("active");
      if (visible) hiddenAnnotationTypes.delete(type);
      else hiddenAnnotationTypes.add(type);
      btn.classList.toggle("active", visible);
      toggleAnnotationType(container, type, visible);
    });
    filterBar.append(btn);
  }
  container.append(summary, filterBar);

  const list = document.createElement("div");
  list.className = "annotation-list";

  const currentSectionId = currentVisibleSectionId();
  const orderedAnnotations = [...currentAnnotations].sort((left, right) => {
    const leftCurrent = left.section_id === currentSectionId ? 0 : 1;
    const rightCurrent = right.section_id === currentSectionId ? 0 : 1;
    if (leftCurrent !== rightCurrent) return leftCurrent - rightCurrent;
    return Date.parse(right.updated_at) - Date.parse(left.updated_at);
  });

  const sectionLevels = new Map<string, number>();
  if (currentDocument) {
    for (const s of currentDocument.sections) {
      if (s.type === "heading") {
        const sid = s.section_id as string | undefined;
        const lv = s.level as number | undefined;
        if (sid && typeof lv === "number") {
          sectionLevels.set(sid, lv);
        }
      }
    }
  }

  for (const anno of orderedAnnotations) {
    const kind = annotationKind(anno);
    const done = annotationTodoDone(anno);
    const item = document.createElement("div");
    item.className = "annotation-item";
    item.dataset.type = kind;
    if (hiddenAnnotationTypes.has(kind)) item.style.display = "none";
    item.dataset.sectionId = anno.section_id;
    if (done) item.classList.add("is-done");

    if (anno.type === "summary") {
      const level = sectionLevels.get(anno.section_id);
      if (level) item.classList.add(`summary-level-${level}`);
    }

    const typeIcon = annotationKindIcon(kind, done);
    const color = safeAnnotationColor(annotationColor(anno));
    const authorName = anno.created_by?.name ?? "convexwf";
    const textRef = annotationTextRef(anno);
    const note = annotationNoteText(anno);
    const body = note || textRef || "(empty)";
    const ref = textRef && note ? textRef : "";
    const timeLabel = formatShortTimestamp(anno.updated_at);

    item.title = body || "Click to scroll";
    item.addEventListener("click", () => {
      const el = contentOutput.querySelector(`[data-section-id="${anno.section_id}"]`);
      if (el) {
        readingActivityCapture?.suppressForJump();
        el.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    });

    item.innerHTML = `
      <div class="anno-item-top">
        <span class="anno-item-type"${color ? ` style="--anno-accent:${color}"` : ""}>
          <span class="anno-icon"${color ? ` style="color:${color}"` : ""}>${typeIcon}</span>
          <strong>${escapeHtml(annotationKindLabel(kind))}</strong>
        </span>
        <span class="anno-item-section">${escapeHtml(authorName)}</span>
      </div>
      ${ref ? `<div class="anno-item-ref">${escapeHtml(ref)}</div>` : ""}
      <div class="anno-item-body">${escapeHtml(body)}</div>
      <div class="anno-item-meta">
        <span>${escapeHtml(timeLabel)}</span>
        ${anno.orphaned ? "<span>Orphaned</span>" : ""}
      </div>
    `;
    if (anno.type === "todo") {
      const toggle = document.createElement("label");
      toggle.className = "anno-todo-toggle";
      toggle.title = done ? "Mark as open" : "Mark as done";
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.className = "anno-todo-checkbox";
      checkbox.checked = done;
      checkbox.addEventListener("click", (event) => event.stopPropagation());
      checkbox.addEventListener("change", () => { void setTodoStatus(anno, checkbox.checked); });
      const labelText = document.createElement("span");
      labelText.textContent = "Done";
      toggle.append(checkbox, labelText);
      item.append(toggle);
    }
    list.append(item);
  }
  container.append(list);
}

async function setTodoStatus(annotation: Annotation, done: boolean): Promise<void> {
  if (annotation.type !== "todo") return;
  const updated: Annotation = {
    ...annotation,
    status: done ? "done" : "open",
    updated_at: new Date().toISOString()
  };
  try {
    const result = await saveReaderAnnotation(updated, annotation.updated_at);
    if (!result.saved) throw new Error("The server rejected the update.");
  } catch (error) {
    feedback.show(`Could not update todo. ${error instanceof Error ? error.message : String(error)}`, "danger");
  } finally {
    await readAfterAnnotationWrite();
  }
}

function toggleAnnotationType(container: HTMLElement, type: string, visible: boolean): void {
  const items = Array.from(container.querySelectorAll(`.annotation-item[data-type="${type}"]`));
  for (const item of items) {
    (item as HTMLElement).style.display = visible ? "" : "none";
  }
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function safeAnnotationColor(value: string | undefined): string | null {
  return value && /^#[0-9a-f]{6}$/i.test(value) ? value : null;
}

function annotationColor(annotation: Annotation): string | undefined {
  if (annotation.type === "highlight" || annotation.type === "note") {
    return annotation.color ?? annotation.created_by?.color;
  }
  return undefined;
}

function countByType(annotations: Annotation[]): { highlight: number; note: number; todo: number; summary: number } {
  return annotations.reduce(
    (acc, annotation) => {
      const kind = annotationKind(annotation);
      if (kind === "highlight") acc.highlight += 1;
      if (kind === "note") acc.note += 1;
      if (kind === "todo") acc.todo += 1;
      if (kind === "summary") acc.summary += 1;
      return acc;
    },
    { highlight: 0, note: 0, todo: 0, summary: 0 }
  );
}

function formatShortTimestamp(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  });
}

function currentVisibleSectionId(): string | null {
  return sectionIdAtReadingLine(
    contentOutput,
    sectionElementIndex,
    (x, y) => document.elementFromPoint(x, y),
    globalThis.innerHeight
  );
}

function sourceSummary(item: KnowledgeItem | undefined, document: KnowledgeDocument | undefined): string {
  const sourceType = item?.sourceType ?? document?.meta.source?.type;
  const sourceUrl = document?.meta.source?.url ?? undefined;
  const typeLabel = sourceType ? sourceType.toUpperCase() : "DOC";
  if (!sourceUrl) {
    return typeLabel;
  }
  try {
    const parsed = new URL(sourceUrl);
    return `${typeLabel} · ${parsed.hostname.replace(/^www\./, "")}`;
  } catch {
    return typeLabel;
  }
}

interface AnnotationSelection {
  sectionId: string;
  text: string;
  range: Range;
  backward: boolean;
  releaseRect: () => DOMRect;
}

function captureAnnotationSelection(event: MouseEvent): AnnotationSelection | undefined {
  const selection = globalThis.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return;
  const range = selection.getRangeAt(0).cloneRange();
  const node = range.commonAncestorContainer;
  const section = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>("[data-section-id]");
  const sectionId = section?.dataset.sectionId;
  const text = range.toString().trim();
  if (!section || !sectionId || !text || !contentOutput.contains(section) || section.closest(".section-translation")) return;

  // Keep the release point relative to the moving end of the selection, so an
  // open editor can follow its source if scrolling or wrapping moves that line.
  const backward = selection.focusNode === range.startContainer && selection.focusOffset === range.startOffset;
  const caret = range.cloneRange();
  caret.collapse(backward);
  const reference = caret.getClientRects().length ? caret : section;
  const rect = reference.getBoundingClientRect();
  const dx = event.clientX - rect.left;
  const dy = event.clientY - rect.top;
  return { sectionId, text, range, backward, releaseRect() {
    const current = reference.getBoundingClientRect();
    return new DOMRect(current.left + dx, current.top + dy, 0, 0);
  } };
}

function isCurrentAnnotationSelection(selection: AnnotationSelection): boolean {
  return contentOutput.contains(selection.range.commonAncestorContainer) && selection.range.toString().trim() === selection.text;
}

function positionAnnotationPopover(popover: HTMLElement, anchor: DOMRect): void {
  const gap = 8;
  const width = popover.offsetWidth;
  const height = popover.offsetHeight;
  const viewport = document.documentElement;
  const left = anchor.left + (anchor.width - width) / 2;
  const below = anchor.bottom + gap;
  const top = below + height <= viewport.clientHeight - gap ? below : anchor.top - gap - height;
  popover.style.left = `${Math.max(gap, Math.min(left, viewport.clientWidth - width - gap))}px`;
  popover.style.top = `${Math.max(gap, Math.min(top, viewport.clientHeight - height - gap))}px`;
}

function showAnnotationToolbar(selection: AnnotationSelection, focusAction?: string): void {
  removeAnnotationToolbar();
  const toolbar = document.createElement("div");
  toolbar.id = "annotation-toolbar";
  toolbar.setAttribute("role", "group");
  toolbar.setAttribute("aria-label", "Text annotation actions");
  toolbar.innerHTML = `
    <button data-action="highlight" type="button">Highlight</button>
    <button data-action="note" type="button">Note</button>
    <button data-action="todo" type="button">Todo</button>
  `;
  // A mouse click on a button must not collapse the native text selection before its click handler runs.
  toolbar.addEventListener("mousedown", event => { if (event.button === 0) event.preventDefault(); });
  for (const btn of Array.from(toolbar.querySelectorAll<HTMLButtonElement>("button"))) {
    btn.addEventListener("click", async () => {
      const action = btn.dataset.action ?? "highlight";
      removeAnnotationToolbar();
      if (!isCurrentAnnotationSelection(selection)) return;
      const { text, sectionId } = selection;
      if (action === "note" || action === "todo") {
        openAnnotationEditor({ mode: "create", kind: action, quote: text, sectionId, selection });
        return;
      }
      const nativeSelection = globalThis.getSelection();
      const selectedRange = nativeSelection?.rangeCount ? nativeSelection.getRangeAt(0) : null;
      if (await saveNewAnnotation(buildHighlightAnnotation(text, sectionId))) {
        if (selectedRange && nativeSelection?.rangeCount && nativeSelection.getRangeAt(0) === selectedRange) {
          nativeSelection.removeAllRanges();
        }
      }
    });
  }
  annotationToolbar = { element: toolbar, selection };
  document.body.append(toolbar);
  positionAnnotationPopover(toolbar, selection.releaseRect());
  if (focusAction) toolbar.querySelector<HTMLButtonElement>(`button[data-action="${focusAction}"]`)?.focus({ preventScroll: true });
}

function removeAnnotationToolbar(): void {
  annotationToolbar?.element.remove();
  annotationToolbar = undefined;
}

function buildHighlightAnnotation(text: string, sectionId: string): Annotation {
  const now = new Date().toISOString();
  return {
    type: "highlight",
    annotation_id: crypto.randomUUID(),
    doc_id: currentDocId,
    section_id: sectionId,
    text_ref: text.slice(0, 500),
    color: settings.annotatorColor,
    created_by: {
      name: settings.annotatorName,
      source: "extension",
      color: settings.annotatorColor
    },
    created_at: now,
    updated_at: now
  };
}

async function saveNewAnnotation(annotation: Annotation): Promise<boolean> {
  if (!currentItemId) return false;
  try {
    const result = await saveReaderAnnotation(annotation);
    if (!result.saved) {
      feedback.show("Could not save. This annotation may already exist.", "danger");
      return false;
    }
    await readAfterAnnotationWrite();
    return true;
  } catch (error) {
    feedback.show(`Could not save. ${error instanceof Error ? error.message : String(error)}`, "danger");
    return false;
  }
}

function buildExportMarkdown(markdown: string, annotations: Annotation[]): string {
  const cleanMarkdown = stripSectionAnchors(markdown);
  if (annotations.length === 0) return cleanMarkdown;
  const grouped = new Map<string, Annotation[]>();
  for (const anno of annotations) {
    const key = anno.type;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key)!.push(anno);
  }
  const parts = [cleanMarkdown, "", "---", "", "## Annotations", ""];
  for (const [type, annos] of grouped) {
    parts.push(`### ${type.charAt(0).toUpperCase() + type.slice(1)}s`, "");
    for (const anno of annos) {
      const textRef = annotationTextRef(anno);
      const noteText2 = annotationNoteText(anno);
      const body = [textRef, noteText2].filter(Boolean).join(" — ");
      const todoPrefix = anno.type === "todo" ? (anno.status === "done" ? "[x] " : "[ ] ") : "";
      parts.push(`- ${todoPrefix}[${type}] ${body || "(empty)"}`);
    }
    parts.push("");
  }
  return parts.join("\n");
}

async function exportCurrentMarkdown(): Promise<void> {
  const docId = currentDocId;
  if (!docId || !currentDocument || exportButton.disabled || exportButton.classList.contains("is-loading")) return;
  exportButton.disabled = true;
  exportButton.classList.add("is-loading");
  exportButton.setAttribute("aria-busy", "true");
  exportButton.textContent = "正在获取 Markdown…";
  try {
    if (!currentMarkdown) {
      const markdown = await fetchMarkdownWithRetry(docId);
      if (docId !== currentDocId) return;
      currentMarkdown = markdown;
      await persistReaderSnapshot();
    }
    const exportText = buildExportMarkdown(currentMarkdown, currentAnnotations);
    if (docId !== currentDocId) return;
    const blobUrl = URL.createObjectURL(new Blob([exportText], { type: "text/markdown;charset=utf-8" }));
    objectUrls.add(blobUrl);
    const link = document.createElement("a");
    link.href = blobUrl;
    link.download = `${safeMarkdownFilename(currentDocument.meta.title || currentItem?.title || "knowledge")}.md`;
    document.body.append(link);
    link.click();
    link.remove();
    globalThis.setTimeout(() => {
      URL.revokeObjectURL(blobUrl);
      objectUrls.delete(blobUrl);
    }, 5000);
    feedback.show("Markdown exported.", "success");
  } catch (error) {
    feedback.show(error instanceof Error ? error.message : String(error), "danger");
  } finally {
    exportButton.disabled = !currentDocument;
    exportButton.classList.remove("is-loading");
    exportButton.removeAttribute("aria-busy");
    exportButton.textContent = "导出 Markdown";
  }
}

async function fetchMarkdownWithRetry(docId: string): Promise<string> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await client.documentMarkdown(docId);
    } catch (error) {
      lastError = error;
      const statusCode = error instanceof Error ? Number(/^\s*(\d{3})/u.exec(error.message)?.[1]) : 0;
      if ((statusCode >= 400 && statusCode < 500 && statusCode !== 429) || attempt === 2) break;
      await new Promise((resolve) => globalThis.setTimeout(resolve, 700 * (attempt + 1)));
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Could not export Markdown.");
}

function safeMarkdownFilename(value: string): string {
  const safe = value.replace(/[<>:"/\\|?*\u0000-\u001f]/gu, " ").replace(/\s+/gu, " ").trim();
  return (safe || "knowledge").slice(0, 120);
}

async function loadCollectionContext(collectionIds: string[] = collectionIdsForCurrentItem): Promise<void> {
  try {
    collectionIds = [...collectionIds];
    let collectionLinks: Array<{ collectionId: string; title: string }> = [];

    if (!currentItem?.itemId) {
      readerCollectionOutput.textContent = "-";
      setCollectionNavigation(null);
      return;
    }

    if (collectionIds.length === 0) {
      readerCollectionOutput.textContent = "None";
      setCollectionNavigation(null);
      return;
    }

    if (collectionLinks.length === 0) {
      const collectionsResult = await client.listCollections();
      collectionLinks = collectionsResult.collections
        .filter((c) => collectionIds.includes(c.collectionId))
        .map((c) => ({ collectionId: c.collectionId, title: c.title }));
    }

    renderCollectionLinks(collectionLinks);

    if (currentDocId && currentItemId && collectionIds[0]) {
      collectionNavData = await client.collectionNavigation(collectionIds[0], currentItemId);
      setCollectionNavigation(collectionNavData);
      return;
    }
    setCollectionNavigation(null);
  } catch {
    if (!readerCollectionOutput.textContent || readerCollectionOutput.textContent === "-") {
      readerCollectionOutput.textContent = "-";
    }
    setCollectionNavigation(null);
  }
}

function renderCollectionLinks(collections: Array<{ collectionId: string; title: string }>): void {
  if (collections.length === 0) {
    readerCollectionOutput.textContent = "None";
    return;
  }
  readerCollectionOutput.replaceChildren();
  collections.forEach((collection, index) => {
    const link = document.createElement("a");
    link.className = "reader-collection-link";
    const params = new URLSearchParams({ structure: "collections", collectionId: collection.collectionId });
    if (category !== "default") params.set("category", category);
    link.href = chrome.runtime.getURL(`items.html?${params.toString()}`);
    link.textContent = collection.title;
    readerCollectionOutput.append(link);
    if (index < collections.length - 1) {
      readerCollectionOutput.append(document.createTextNode(", "));
    }
  });
}

function setCollectionNavigation(
  navigation: {
    previous: { itemId: string; title?: string; normalizedUrl?: string } | null;
    next: { itemId: string; title?: string; normalizedUrl?: string } | null;
  } | null
): void {
  collectionNav.hidden = !navigation?.previous && !navigation?.next;

  prevInCollectionBtn.hidden = !navigation?.previous;
  nextInCollectionBtn.hidden = !navigation?.next;

  prevInCollectionBtn.disabled = !navigation?.previous;
  nextInCollectionBtn.disabled = !navigation?.next;

  prevInCollectionBtn.title = navigation?.previous?.title || navigation?.previous?.normalizedUrl || "";
  nextInCollectionBtn.title = navigation?.next?.title || navigation?.next?.normalizedUrl || "";
}

async function navigateInCollection(direction: "prev" | "next"): Promise<void> {
  const target = direction === "prev" ? collectionNavData.previous : collectionNavData.next;
  if (!target) return;
  const params = new URLSearchParams({ itemId: target.itemId });
  if (category !== "default") params.set("category", category);
  await openKnowledgePage(`reader.html?${params.toString()}`);
}

function itemsPagePath(): string {
  return category === "default" ? "items.html" : `items.html?category=${encodeURIComponent(category)}`;
}
