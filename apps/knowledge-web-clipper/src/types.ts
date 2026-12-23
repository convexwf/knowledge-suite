export type InputMode = "browser_html" | "server_fetch";
export type PanelView = "preview" | "json" | "rawdoc" | "parser" | "saved" | "batch";
export type KnowledgeItemState = "empty" | "captured" | "parsed";
export type KnowledgeSourceType = "url" | "singlefile_html" | "pdf" | "epub" | "markdown";
export type KnowledgeItemDeleteMode = "remove" | "purge";
export interface KnowledgeCategoryListResult {
  categories: string[];
  defaultCategory: "default";
}
export const STORE_CLEAR_CONFIRMATION = "CLEAR KNOWLEDGE STORE";
export const STORE_CLEAR_PARSED_CONFIRMATION = "CLEAR PARSED RESULTS";

export interface PageSnapshot {
  pageUrl: string;
  canonicalUrl?: string;
  pageTitle?: string;
  title?: string;
  html: string;
  text?: string;
  diagnostics?: {
    htmlLength: number;
    textLength: number;
    shadowRootCount: number;
  };
  capturedAt: string;
  meta: Record<string, string>;
  selectionHtml?: string;
}

export interface ExtensionSettings {
  serverUrl: string;
  token: string;
  profiles: ServerProfile[];
  activeProfileId: string;
  defaultInputMode: InputMode;
  allowServerFetch: boolean;
  autoRefresh: boolean;
  healthCheckOnOpen: boolean;
  requestTimeoutMs: number;
  showParserDiagnostics: boolean;
  savedListLimit: number;
  defaultPanelTab: PanelView;
  themeMode: ThemeMode;
  annotatorName: string;
  annotatorColor: string;
  translationTargetLang: string;
}

export type ThemeMode = "system" | "light" | "dark";

export interface ServerProfile {
  id: string;
  name: string;
  serverUrl: string;
  token: string;
}

export interface ServerProfileState {
  profiles: ServerProfile[];
  activeProfileId: string;
}

export interface ServerProfileExportPayload extends ServerProfileState {
  schemaVersion: 1;
}

export type KnowledgeCaptureRequestBody =
  | { inputMode: "browser_html"; snapshot: PageSnapshot }
  | { inputMode: "server_fetch"; url: string };

export type KnowledgeCaptureSaveRequestBody = KnowledgeCaptureRequestBody & {
  candidateId?: string;
  category?: string;
};

export interface ActiveTabInfo {
  tabId: number;
  url: string;
  title?: string;
  isFileUrl: boolean;
}

export interface PreviewResult {
  rawdoc: RawDoc;
  markdown: string;
  document: KnowledgeDocument;
  candidatePreviews?: CandidatePreview[];
  selectedCandidateId?: string;
  serverSelectedCandidateId?: string;
  activeCandidateId?: string;
  status: KnowledgeItemStatusResult;
}

export interface CandidatePreview {
  id: string;
  method: string;
  adapterId?: string;
  selector?: string;
  selected: boolean;
  serverSelected?: boolean;
  score: number;
  metrics: Record<string, unknown>;
  warnings: string[];
  reason: string;
  markdown: string;
  document: KnowledgeDocument;
}

export interface RawDoc {
  rawdoc_id: string;
  source_type: KnowledgeSourceType;
  source_uri: string;
  fetch_time: string;
  content_type?: string;
  content_length?: number;
  metadata?: {
    inputMode?: InputMode;
    normalizedUrl?: string;
    title?: string;
    pageTitle?: string;
    contentTitle?: string;
    displayTitle?: string;
    parserMethod?: string;
    parserProfile?: string;
    parserWarnings?: string[];
    matchedAdapters?: Array<Record<string, unknown>>;
    parserCandidates?: Array<Record<string, unknown>>;
    defuddle?: Record<string, unknown>;
    meta?: Record<string, string>;
    [key: string]: unknown;
  };
}

export interface KnowledgeDocument {
  doc_id: string;
  meta: {
    title: string;
    page_title?: string;
    source?: {
      type?: "html" | "pdf" | "epub" | "markdown";
      url?: string | null;
      rawdoc_id?: string;
      [key: string]: unknown;
    };
    authors?: string[];
    published_at?: string | null;
    updated_at?: string | null;
    ingested_at?: string;
    language?: string;
    tags?: string[];
    parser_version?: string;
  };
  sections: Array<{
    section_id?: string;
    anchor_id?: string;
    type: string;
    level?: number;
    content?: string;
    language?: string;
    items?: Array<string | { text: string; items?: string[] }>;
    rows?: unknown[];
    assets?: Array<{
      asset_id?: string;
      path?: string;
      source_url?: string;
      relative_path?: string;
      alt?: string;
      caption?: string | null;
    }>;
    [key: string]: unknown;
  }>;
}

export interface DocumentOutlineEntry {
  title: string;
  level: number;
  target: string;
  targetAvailable: boolean;
}

export interface DocumentOutlineResult {
  formatVersion: 1;
  docId: string;
  entries: DocumentOutlineEntry[];
  diagnostics: Array<{
    entryIndex: number;
    code: "target_not_found";
    target: string;
  }>;
}

export interface KnowledgeItem {
  itemId: string;
  sourceType: KnowledgeSourceType;
  identityHash: string;
  activeRawdocId: string;
  activeDocId?: string;
  normalizedUrl?: string;
  originalUrl?: string;
  canonicalUrl?: string;
  title?: string;
  pageTitle?: string;
  contentTitle?: string;
  displayTitle?: string;
  subtitle?: string;
  creators: string[];
  language?: string;
  tags: string[];
  category: string;
  state: "captured" | "parsed";
  createdAt: string;
  updatedAt: string;
  parsedAt?: string;
  collectionIds?: string[];
  readingProgress?: ReadingProgressSnapshot | null;
}

export interface ReadingProgressSnapshot {
  schemaVersion: 1;
  sectionId: string | null;
  updatedAt: string | null;
  revision: number;
}

export interface KnowledgeItemListResult {
  items: KnowledgeItem[];
}

export interface KnowledgeSearchResultItem {
  chunkId: string;
  itemId?: string;
  docId: string;
  rawdocId: string;
  sectionIds: string[];
  title: string;
  pageTitle?: string;
  contentTitle?: string;
  displayTitle?: string;
  sourceUrl?: string;
  normalizedUrl?: string;
  headingPath?: string;
  snippet: string;
  score: number;
  parserVersion?: string;
  parserMethod?: string;
  parserProfile?: string;
}

export interface KnowledgeSearchResponse {
  query: string;
  retriever: "sqlite_fts" | "hybrid" | "disabled";
  results: KnowledgeSearchResultItem[];
}

export interface KnowledgeItemDetailResult {
  item: KnowledgeItem;
  rawdoc?: RawDoc;
  document?: KnowledgeDocument;
  collectionIds?: string[];
}

export interface ReaderBootstrapResult extends KnowledgeItemDetailResult {
  documentId: string | null;
  outline: DocumentOutlineResult | null;
  annotations: Annotation[];
}

export interface ReadingProgressUpdateResult {
  itemId: string;
  progress: ReadingProgressSnapshot;
}

export interface KnowledgeItemDeleteResult {
  itemId: string;
  deleted: boolean;
  mode: KnowledgeItemDeleteMode;
  previousState: "captured" | "parsed";
  currentState: "empty" | "captured";
  deletedFiles: string[];
  removedDocId?: string;
  removedRawdocId?: string;
}

export interface EpubImportResult {
  knowledgeItem: KnowledgeItem;
  rawdoc: RawDoc;
  document: KnowledgeDocument;
  markdown: string;
  saved: true;
  paths: {
    rawContentPath: string;
    rawdocPath: string;
    documentPath: string;
    markdownPath: string;
  };
  warnings?: string[];
}

export interface MarkdownImportResult extends EpubImportResult {
  warnings?: string[];
}

export interface GitHubMarkdownRequest {
  owner: string;
  repo: string;
  ref: string;
  path: string;
  tags?: string[];
  category?: string;
}

export interface GitHubMarkdownAssetSummary {
  path: string;
  blobSha?: string;
  size?: number;
  mediaType: string;
  delivery: "raw" | "proxy";
}

export interface GitHubMarkdownScanFile {
  path: string;
  blobSha: string;
  size: number;
  referencedAssetCount: number;
  assets: GitHubMarkdownAssetSummary[];
  warnings: string[];
}

export interface GitHubMarkdownScanResult {
  owner: string;
  repo: string;
  ref: string;
  path: string;
  commitSha: string;
  private: boolean;
  files: GitHubMarkdownScanFile[];
  warnings: string[];
}

export interface GitHubMarkdownImportResult {
  commitSha: string;
  results: Array<{
    path: string;
    saved: boolean;
    knowledgeItem?: KnowledgeItem;
    warnings?: string[];
    error?: string;
  }>;
}

export interface GitHubMarkdownRefreshResult {
  updated: boolean;
  status: "up_to_date" | "updated" | "remote_deleted";
  commitSha?: string;
  checkedAt: string;
  knowledgeItem?: KnowledgeItem;
  rawdoc?: RawDoc;
  document?: KnowledgeDocument;
  markdown?: string;
  warnings?: string[];
  oldCommitSha?: string;
}

export interface GitHubMarkdownUpdateStatusResult {
  status: "up_to_date" | "update_available" | "remote_deleted" | "unavailable";
  commitSha?: string;
  checkedAt: string;
}

export interface SavedKnowledgeItem {
  normalizedUrl: string;
  urlHash: string;
  state: "captured" | "parsed";
  hasRawdoc: true;
  hasDocument: boolean;
  originalUrl?: string;
  canonicalUrl?: string;
  title?: string;
  pageTitle?: string;
  contentTitle?: string;
  displayTitle?: string;
  itemId?: string;
  docId?: string;
  rawdocId?: string;
  captureSavedAt: string;
  captureUpdatedAt: string;
  parseUpdatedAt?: string;
}

export interface KnowledgeDeleteByUrlResult extends KnowledgeItemStatusResult {
  deleted: boolean;
  mode: KnowledgeItemDeleteMode;
  previousState: "captured" | "parsed";
  currentState: "empty" | "captured";
  removedDocId?: string;
  removedRawdocId?: string;
  deletedFiles?: string[];
}

export interface CheckCollectionNameResult {
  exists: boolean;
}

export interface CollectionSummary {
  collectionId: string;
  title: string;
  rootUrl?: string;
  normalizedRootUrl?: string;
  sourceType: string;
  state: string;
  itemCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface CollectionDetail {
  collection: CollectionSummary;
  items: Array<{
    collectionItemId: string;
    itemId?: string;
    normalizedUrl: string;
    docId?: string;
    rawdocId?: string;
    title?: string;
    pageTitle?: string;
    displayTitle?: string;
    orderIndex: number;
    source?: string;
    state: string;
    sourceType?: KnowledgeSourceType;
    itemState?: KnowledgeItem["state"];
    creators?: string[];
    language?: string;
    updatedAt: string;
  }>;
}

export interface StoreMaintenanceScan {
  storeRoot: string;
  scannedAt: string;
  database: {
    exists: boolean;
    path: string;
    sizeBytes: number;
  };
  tables: {
    knowledgeItems?: number;
    webItems: number;
    epubMetadata?: number;
    rawdocs: number;
    documents: number;
    chunks: number;
    collections: number;
    collectionItems: number;
    batchJobs: number;
    batchItems: number;
  };
  files: {
    rawdocs: number;
    documents: number;
    outlines: number;
    markdown: number;
    assets: number;
    totalContentFiles: number;
  };
  totals: {
    rows: number;
    contentFiles: number;
  };
  parsedResults?: {
    parsedItems?: number;
    parsedWebItems: number;
    documentRows: number;
    chunkRows: number;
    collectionItemRefs: number;
    batchItemRefs: number;
    derivedFiles: number;
  };
}

export interface StoreClearResult {
  cleared: true;
  mode: "all";
  before: StoreMaintenanceScan;
  after: StoreMaintenanceScan;
}

export interface StoreClearParsedResult {
  cleared: true;
  mode: "parsed";
  before: StoreMaintenanceScan;
  after: StoreMaintenanceScan;
}

// ---- Annotation types ----

export type AnnotationType = "highlight" | "note" | "todo" | "summary" | "tag" | "bookmark";

export interface AnnotationCreator {
  name: string;
  source: "extension" | "mcp" | "legacy" | "system";
  color?: string;
}

interface AnnotationBase {
  created_by?: AnnotationCreator;
}

export interface HighlightAnnotation extends AnnotationBase {
  type: "highlight";
  annotation_id: string;
  doc_id: string;
  section_id: string;
  text_ref: string;
  note?: string;
  color?: string;
  created_at: string;
  updated_at: string;
  orphaned?: boolean;
  orphaned_at?: string;
}

export interface NoteAnnotation extends AnnotationBase {
  type: "note";
  annotation_id: string;
  doc_id: string;
  section_id: string;
  note: string;
  text_ref?: string;
  color?: string;
  created_at: string;
  updated_at: string;
  orphaned?: boolean;
  orphaned_at?: string;
}

export interface TodoAnnotation extends AnnotationBase {
  type: "todo";
  annotation_id: string;
  doc_id: string;
  section_id: string;
  note: string;
  text_ref?: string;
  status: "open" | "done";
  created_at: string;
  updated_at: string;
  orphaned?: boolean;
  orphaned_at?: string;
}

export interface SummaryAnnotation extends AnnotationBase {
  type: "summary";
  annotation_id: string;
  doc_id: string;
  section_id: string;
  note: string;
  ai_model: string;
  created_at: string;
  updated_at: string;
  orphaned?: boolean;
  orphaned_at?: string;
}

export interface TagAnnotation extends AnnotationBase {
  type: "tag";
  annotation_id: string;
  doc_id: string;
  section_id: string;
  label: string;
  created_at: string;
  updated_at: string;
  orphaned?: boolean;
  orphaned_at?: string;
}

export interface BookmarkAnnotation extends AnnotationBase {
  type: "bookmark";
  annotation_id: string;
  doc_id: string;
  section_id: string;
  label?: string;
  created_at: string;
  updated_at: string;
  orphaned?: boolean;
  orphaned_at?: string;
}

export type Annotation =
  | HighlightAnnotation
  | NoteAnnotation
  | TodoAnnotation
  | SummaryAnnotation
  | TagAnnotation
  | BookmarkAnnotation;

export interface AnnotationListResult {
  doc_id: string | null;
  annotations: Annotation[];
}

export interface AnnotationContext {
  docId: string;
  sectionId: string;
  heading: string;
  before: string;
  target: string;
  after: string;
}

export interface AnnotationSaveResult {
  saved: boolean;
  annotation_id: string;
}

export interface AnnotationDeleteResult {
  deleted: boolean;
  annotation_id: string;
}

export interface AnnotationDeleteAllResult {
  deleted: boolean;
  doc_id: string;
  count: number;
}

export interface AnnotationDocSummary {
  doc_id: string;
  title: string | null;
  count: number;
  types: Record<string, number>;
}

export interface AnnotationItemSummary {
  itemId: string;
  docId: string;
  normalizedUrl?: string;
  title: string | null;
  displayTitle?: string;
  count: number;
  types: Record<string, number>;
}

export interface AnnotationItemListResult {
  items: AnnotationItemSummary[];
}

export interface TranslationContentBlock {
  k: "h" | "p" | "bq" | "cap" | "ul" | "table";
  lvl?: number;
  t?: string;
  items?: Array<string | { t: string; items?: string[] }>;
  rows?: string[][];
}

export interface TranslationContent {
  v: 1;
  blocks: TranslationContentBlock[];
}

export type TranslationPartStatus = "pending" | "running" | "done" | "failed" | "stale";
export type TranslationStatus = "planned" | "running" | "partial" | "done" | "failed" | "cancelled" | "stale";

export interface TranslationBundlePart {
  partId: string;
  partIndex: number;
  scopeSectionId: string | null;
  startSectionId: string;
  endSectionId: string;
  startSectionIndex: number;
  endSectionIndex: number;
  sectionIds: string[];
  sourceHash: string;
  sourceChars: number;
  status: TranslationPartStatus;
  origin: "ai" | "human";
  content: TranslationContent | null;
  error: string | null;
  updatedAt: string;
}

export interface TranslationBundleResponse {
  schemaVersion: 1;
  itemId: string | null;
  docId: string;
  targetLang: string;
  translation: {
    translationId: string;
    status: TranslationStatus;
    model: string;
    promptVersion: string;
    planHash: string;
    unitCount: number;
    completedCount: number;
    failedCount: number;
    updatedAt: string;
  } | null;
  parts: TranslationBundlePart[];
  missingSectionIds: string[];
  plan: {
    unitCount: number;
    stale: boolean;
    reason: "no_document" | "already_target_language" | "ai_disabled" | null;
  };
}

export interface TranslationCreateRequest {
  target_lang?: string;
  section_ids?: string[];
  part_ids?: string[];
  force?: boolean;
  part_chars?: number;
  translate_headings?: boolean;
}

export interface TranslationTaskState {
  task_id: string;
  kind: "translation";
  doc_id: string;
  target_lang: string;
  status: "running" | "paused" | "cancelling" | "cancelled" | "done" | "partial" | "failed";
  total: number;
  skipped: number;
  completed: number;
  failed: number;
  current_part_index: number | null;
  current_section_id: string | null;
  plan_hash: string;
  replaced: string | null;
}

export interface KnowledgeItemStatusResult {
  normalizedUrl: string;
  urlHash: string;
  state: KnowledgeItemState;
  hasRawdoc: boolean;
  hasDocument: boolean;
  originalUrl?: string;
  canonicalUrl?: string;
  captureSavedAt?: string;
  captureUpdatedAt?: string;
  parseUpdatedAt?: string;
  title?: string;
  pageTitle?: string;
  contentTitle?: string;
  displayTitle?: string;
  itemId?: string;
  docId?: string;
  rawdocId?: string;
}

export interface HealthResult {
  ok: boolean;
  service: string;
  version: string;
  storeRoot: string;
  store: {
    type: string;
    indexPath: string;
  };
  limits: {
    fetchTimeoutMs: number;
    maxHtmlBytes: number;
    maxImportBytes?: number;
  };
  ai?: {
    enabled: boolean;
    provider: string;
    model: string | null;
    remote: boolean;
  };
  translation?: {
    enabled: boolean;
    defaultTargetLang: string;
    model: string | null;
    partChars?: number;
    concurrency?: number;
  };
}

export interface BatchCandidate {
  url: string;
  text?: string;
  titleHint?: string;
  source?: string;
  order?: number;
  depth?: number;
}

export interface BatchDiscoverItem {
  url: string;
  normalizedUrl: string;
  titleHint?: string;
  source?: string;
  order: number;
  depth: number;
  selectedByDefault: boolean;
  status: KnowledgeItemState;
  docId?: string;
  rawdocId?: string;
}

export interface CollectionItem {
  collectionItemId: string;
  collectionId: string;
  normalizedUrl: string;
  docId?: string;
  rawdocId?: string;
  title?: string;
  pageTitle?: string;
  contentTitle?: string;
  displayTitle?: string;
}

export interface BatchDiscoverResult {
  pageUrl: string;
  items: BatchDiscoverItem[];
  stats: {
    inputCount: number;
    dedupedCount: number;
    selectedCount: number;
  };
}

export type BatchItemState =
  | "pending"
  | "fetching"
  | "parsing"
  | "saving"
  | "saved"
  | "skipped"
  | "failed"
  | "cancelled";

export interface BatchJobItem {
  itemId: string;
  jobId: string;
  collectionId?: string;
  url: string;
  normalizedUrl?: string;
  source?: string;
  titleHint?: string;
  state: BatchItemState;
  rawdocId?: string;
  docId?: string;
  errorCode?: string;
  errorMessage?: string;
  attemptCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface BatchJobResult {
  collectionId?: string;
  jobId: string;
  state: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  total: number;
  saved: number;
  skipped: number;
  failed: number;
  cancelled: number;
  items: BatchJobItem[];
}
