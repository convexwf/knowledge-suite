import { createHash } from "node:crypto";
import { WriteQueue } from "./write-queue.js";
import type { StoreChange } from "./change-events.js";
import { DatabaseSync } from "node:sqlite";
import { statSync } from "node:fs";
import { copyFile, link, mkdir, readFile, readdir, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, join } from "node:path";
import {
  Annotation,
  AnnotationFile,
  AnnotationFileSchema,
  BatchItemState,
  BatchJobItem,
  BatchJobResponse,
  BatchJobState,
  CollectionItem,
  CollectionState,
  CollectionSummary,
  ContextCitation,
  ContextPackResponse,
  DocumentOutlineEntry,
  DocumentOutlineFile,
  DocumentOutlineResponse,
  KnowledgeItem,
  KnowledgeItemDeleteMode,
  KnowledgeItemDeleteResponse,
  KnowledgeDocument,
  ReadingProgressSnapshot,
  makeId,
  normalizeUrlForKnowledge,
  RawDoc,
  SearchResultItem,
  StoreClearParsedResponse,
  StoreClearResponse,
  StoreMaintenanceScan,
  TranslationContent,
  TranslationContentSchema,
  TranslationPartStatus,
  TranslationStatus,
  urlHash
} from "@uknowledge/knowledge-schema";
import { buildChunks } from "./chunks.js";
import { cosineSimilarity, type KnowledgeEmbedder } from "./embeddings/index.js";
import type { SearchMode } from "./config.js";
import { ShardedSearchIndex, type SearchChunkRecord } from "./search-index-store.js";
import {
  packageContentBytes,
  packageContentHash,
  readerPackageContentHash,
  serializeDocumentFile,
  serializeMarkdownFile,
  serializeOutlineFile,
  type PackageEntry
} from "./package.js";
import { resolveInsideRoot } from "./path-guard.js";

interface StoreFileIdentity {
  dev: bigint;
  ino: bigint;
}

// ── Row interfaces (target model) ──────────────────────────────────────────

export interface KnowledgeCatalogItem {
  itemId: string;
  docId: string | null;
  title: string;
  sourceType: string;
  state: string;
  updatedAt: string;
  parsedAt: string | null;
  contentHash: string | null;
  contentBytes: number | null;
  sectionCount: number | null;
  assetCount: number | null;
  sourceUrl: string | null;
}

export type ReaderListPageEntry =
  | { kind: "standalone"; item: KnowledgeItem }
  | { kind: "collection"; collection: CollectionSummary };

export interface ReaderListPage {
  entries: ReaderListPageEntry[];
  page: number;
  pageSize: number;
  total: number;
}

export interface SyncedCollectionMember {
  membershipId: string;
  memberItemId: string;
  orderIndex: number;
  depth: number;
  parentMembershipId: string | null;
  inclusionMode: string;
  inclusionReason: string | null;
  sourceRuleId: string | null;
}

interface ItemRow {
  item_id: string;
  item_type: "document" | "collection";
  source_type: "url" | "singlefile_html" | "pdf" | "epub" | "markdown" | "virtual_collection";
  identity_key: string | null;
  title: string | null;
  subtitle: string | null;
  creators_json: string;
  language: string | null;
  tags_json: string;
  category: string;
  state: "empty" | "captured" | "parsed" | "stale" | "archived";
  member_visibility_mode: "hide_members" | "show_members" | null;
  active_capture_id: string | null;
  active_doc_id: string | null;
  created_at: string;
  updated_at: string;
  parsed_at: string | null;
  reading_progress_json: string | null;
}

interface ItemAliasRow {
  alias_id: string;
  item_id: string;
  alias_type: string;
  alias_value: string;
  is_primary: number;
  created_at: string;
}

interface ItemAliasInfo {
  normalizedUrl?: string;
  originalUrl?: string;
  canonicalUrl?: string;
  rootUrl?: string;
  normalizedRootUrl?: string;
}

interface RawdocRow {
  capture_id: string;
  item_id: string;
  source_uri: string;
  source_type: string;
  input_mode: string;
  content_type: string | null;
  content_length: number | null;
  content_hash: string | null;
  content_ext: string;
  page_title: string | null;
  captured_at: string | null;
  fetched_at: string | null;
  created_at: string;
}

interface DocumentRow {
  doc_id: string;
  item_id: string;
  capture_id: string;
  title: string;
  page_title: string | null;
  source_url: string | null;
  language: string | null;
  authors_json: string | null;
  published_at: string | null;
  parser_version: string;
  parser_method: string;
  parser_profile: string | null;
  content_hash: string | null;
  created_at: string;
  updated_at: string;
}

interface ActiveDocumentInfo {
  page_title: string | null;
  content_title: string | null;
}

interface CollectionMembershipRow {
  membership_id: string;
  collection_item_id: string;
  member_item_id: string;
  order_index: number;
  depth: number;
  parent_membership_id: string | null;
  inclusion_mode: string;
  inclusion_reason: string | null;
  source_rule_id: string | null;
  created_at: string;
  updated_at: string;
}

interface SearchChunkRow {
  chunk_id: string;
  doc_id: string;
  item_id: string;
  capture_id: string;
  chunk_index: number;
  title: string;
  page_title: string | null;
  source_url: string | null;
  normalized_url: string | null;
  source_type: string | null;
  category: string | null;
  heading_path: string | null;
  section_ids_json: string;
  text: string;
  token_estimate: number | null;
  char_count: number;
  parser_version: string | null;
  parser_method: string | null;
  parser_profile: string | null;
  content_hash: string;
  created_at: string;
  updated_at: string;
  score?: number;
  rank?: number;
}

// Transitional batch queue rows. Keep them until refresh_* storage replaces
// the current batch execution model.
interface BatchJobRow {
  job_id: string;
  collection_id: string | null;
  source_page_url: string;
  mode: string;
  state: BatchJobState;
  total_count: number;
  saved_count: number;
  skipped_count: number;
  failed_count: number;
  cancelled_count: number;
  options_json: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

interface BatchItemRow {
  item_id: string;
  job_id: string;
  collection_id: string | null;
  url: string;
  normalized_url: string | null;
  source: string | null;
  title_hint: string | null;
  state: string;
  rawdoc_id: string | null;
  doc_id: string | null;
  error_code: string | null;
  error_message: string | null;
  attempt_count: number;
  created_at: string;
  updated_at: string;
}

interface DocumentStatistics {
  sectionCount: number;
  headingCount: number;
  paragraphCount: number;
  tableCount: number;
  figureCount: number;
  imageCount: number;
  assetCount: number;
  charCount: number;
}

type DocumentMetaWithDerivedInfo = KnowledgeDocument["meta"] & {
  cover_asset_id?: string;
  statistics?: DocumentStatistics;
};

interface EpubMetadataInput {
  isbn?: string;
  publisher?: string;
  publishedAt?: string;
  identifiers?: Record<string, string>;
  coverAssetId?: string;
  chapterCount?: number;
  metadata?: Record<string, unknown>;
}

interface SearchOptions {
  limit?: number;
  docId?: string;
  url?: string;
  parserMethod?: string;
  trace?: boolean;
  category?: string;
}

export interface StoreOptions {
  onChange?: (category: string, change: StoreChange) => void;
  search?: SearchMode;
  embedder?: KnowledgeEmbedder;
  categories?: string[];
  databasePath?: string;
  databaseCategory?: string;
  searchDirectory?: string;
  searchFilePrefix?: string;
  isAssetReferencedElsewhere?: (assetId: string, excludingDocId: string) => Promise<boolean>;
}

interface ChunkForEmbedding {
  itemId: string;
  chunkId: string;
  contentHash: string;
  text: string;
}

interface ChunkEmbeddingInput {
  itemId: string;
  chunkId: string;
  part: number;
  contentHash: string;
  text: string;
}

interface ContextOptions extends SearchOptions {
  maxChars?: number;
}

interface CollectionItemDetail extends CollectionItem {
  creators?: string[];
  language?: string;
  sourceType?: KnowledgeItem["sourceType"];
  itemState?: KnowledgeItem["state"];
}

export interface TranslationRecord {
  translation_id: string;
  doc_id: string;
  item_id: string;
  target_lang: string;
  source_lang: string | null;
  model: string;
  prompt_version: string;
  plan_hash: string;
  plan_options_json: string;
  unit_count: number;
  status: TranslationStatus;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface TranslationPartRecord {
  part_id: string;
  translation_id: string;
  doc_id: string;
  target_lang: string;
  part_index: number;
  scope_section_id: string | null;
  start_section_id: string;
  end_section_id: string;
  start_section_index: number;
  end_section_index: number;
  section_ids_json: string;
  source_hash: string;
  source_chars: number;
  source_lang: string | null;
  content: string | null;
  content_format: string;
  status: TranslationPartStatus;
  origin: "ai" | "human";
  attempts: number;
  error: string | null;
  edited_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface TranslationPartInput {
  partId: string;
  translationId: string;
  docId: string;
  targetLang: string;
  partIndex: number;
  scopeSectionId: string | null;
  startSectionId: string;
  endSectionId: string;
  startSectionIndex: number;
  endSectionIndex: number;
  sectionIds: string[];
  sourceHash: string;
  sourceChars: number;
  sourceLang: string | null;
  content: TranslationContent | null;
  status: TranslationPartStatus;
  origin?: "ai" | "human";
  attempts?: number;
  error?: string | null;
  editedAt?: string | null;
}

export interface TranslationUpsertInput {
  translationId: string;
  docId: string;
  itemId: string;
  targetLang: string;
  sourceLang: string | null;
  model: string;
  promptVersion: string;
  planHash: string;
  planOptionsJson?: string;
  unitCount: number;
  status: TranslationStatus;
  error?: string | null;
}


const STORE_SCHEMA_VERSION = 22;
const LEGACY_ANNOTATION_CREATOR = { name: "convexwf", source: "legacy" as const, color: "#fff2a8" };

export class AnnotationConflictError extends Error {
  constructor() { super("This annotation was changed or deleted. Reopen it to review the latest version."); }
}

export class InvalidOutlineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidOutlineError";
  }
}

// ── Helpers ────────────────────────────────────────────────────────────────

function sha256(input: string): string {
  return createHash("sha256").update(input, "utf-8").digest("hex");
}

function sha256Buffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function safeJsonArray(raw: string): string[] {
  try { return JSON.parse(raw) as string[]; } catch { return []; }
}

function readingProgressFromJson(raw: string | null | undefined): ReadingProgressSnapshot | null {
  if (raw == null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    throw new Error("Stored reading progress contains invalid JSON.");
  }
  if (!isObjectRecord(value) || value.schemaVersion !== 1) {
    throw new Error("Stored reading progress has an unsupported schema.");
  }
  if (value.sectionId !== null && (typeof value.sectionId !== "string" || value.sectionId.length === 0 || value.sectionId.length > 512)) {
    throw new Error("Stored reading progress has an invalid sectionId.");
  }
  if (value.updatedAt !== null && (typeof value.updatedAt !== "string" || !Number.isFinite(Date.parse(value.updatedAt)))) {
    throw new Error("Stored reading progress has an invalid updatedAt.");
  }
  if (typeof value.revision !== "number" || !Number.isInteger(value.revision) || value.revision < 0) {
    throw new Error("Stored reading progress has an invalid revision.");
  }
  return {
    schemaVersion: 1,
    sectionId: value.sectionId,
    updatedAt: value.updatedAt,
    revision: value.revision
  };
}

function pageTitleFor(document: KnowledgeDocument, rawdoc: RawDoc): string {
  const metaTitle = document.meta.page_title;
  if (metaTitle && metaTitle !== document.meta.title) return metaTitle;
  const rawPageTitle = (rawdoc.metadata as Record<string, unknown> | undefined)?.pageTitle;
  if (typeof rawPageTitle === "string" && rawPageTitle !== document.meta.title) return rawPageTitle;
  return document.meta.title;
}

function titleFields(
  pageTitle: string | null,
  contentTitle: string | null,
  normalizedUrl: string
): { title: string; pageTitle?: string; contentTitle?: string; displayTitle: string } {
  const displayTitle = pageTitle || contentTitle || tryHostnameTitle(normalizedUrl);
  return {
    title: displayTitle,
    pageTitle: pageTitle ?? undefined,
    contentTitle: contentTitle ?? undefined,
    displayTitle
  };
}

function tryHostnameTitle(input: string): string {
  try { return new URL(input).hostname; } catch { return input.slice(0, 80) || "Untitled"; }
}

function parserInfoFor(document: KnowledgeDocument, rawdoc: RawDoc): {
  version: string;
  method: string;
  profile: string | null;
} {
  const meta = rawdoc.metadata as Record<string, unknown> | undefined;
  const parserVersion = document.meta.parser_version ?? "0.0.0";
  const inferredMethod = parserVersion.includes(":")
    ? parserVersion.slice(parserVersion.lastIndexOf(":") + 1)
    : "unknown";
  return {
    version: (meta?.parserVersion as string) ?? parserVersion,
    method: (meta?.parserMethod as string) ?? inferredMethod,
    profile: (meta?.parserProfile as string | undefined) ?? null
  };
}

function sanitizeExtension(ext: string): string {
  return ext.replace(/[^a-zA-Z0-9]/g, "").slice(0, 10);
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error &&
    (error as NodeJS.ErrnoException).code === "ENOENT";
}

function isAlreadyExists(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error &&
    (error as NodeJS.ErrnoException).code === "EEXIST";
}

function contentExtension(sourceType: string): string {
  if (sourceType === "epub") return "epub";
  if (sourceType === "pdf") return "pdf";
  if (sourceType === "markdown") return "md";
  return "html";
}

function pathsFor(docId: string, captureId: string) {
  return {
    rawHtmlPath: `rawdocs/${captureId}.html`,
    rawdocPath: `rawdocs/${captureId}.json`,
    documentPath: `documents/${docId}.json`,
    markdownPath: `markdown/${docId}.md`
  };
}

function outlinePathFor(docId: string): string {
  return `outlines/${docId}.json`;
}

function initialOutlineFor(document: KnowledgeDocument): DocumentOutlineFile {
  const titleHeading = leadingTitleHeading(document);
  const entries: DocumentOutlineEntry[] = [
    { title: document.meta.title, level: 1, target: "top" }
  ];

  for (const section of document.sections) {
    if (section.type !== "heading" || !section.section_id || !section.content?.trim()) continue;
    if (titleHeading?.section_id && section.section_id === titleHeading.section_id) continue;
    const level = section.level ?? 2;
    if (!Number.isInteger(level) || level < 1 || level > 6) continue;
    entries.push({ title: section.content.trim(), level, target: section.section_id });
  }

  return { formatVersion: 1, docId: document.doc_id, entries };
}

function leadingTitleHeading(document: KnowledgeDocument): KnowledgeDocument["sections"][number] | undefined {
  const title = normalizeOutlineTitle(document.meta.title);
  if (!title) return undefined;
  const firstHeading = document.sections.find(
    (section) => section.type === "heading" && section.content?.trim(),
  );
  if (!firstHeading || normalizeOutlineTitle(firstHeading.content ?? "") !== title) return undefined;
  return firstHeading;
}

function normalizeOutlineTitle(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

function validateOutlineFile(value: unknown, docId: string): DocumentOutlineFile {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new InvalidOutlineError("Outline file must contain a JSON object.");
  }
  const outline = value as Record<string, unknown>;
  if (outline.formatVersion !== 1) {
    throw new InvalidOutlineError("Unsupported Outline formatVersion. Expected 1.");
  }
  if (outline.docId !== docId) {
    throw new InvalidOutlineError(`Outline docId does not match requested document ${docId}.`);
  }
  if (!Array.isArray(outline.entries)) {
    throw new InvalidOutlineError("Outline entries must be an array.");
  }

  const entries = outline.entries.map((entry, index): DocumentOutlineEntry => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new InvalidOutlineError(`Outline entry ${index + 1} must be an object.`);
    }
    const candidate = entry as Record<string, unknown>;
    if (typeof candidate.title !== "string" || !candidate.title.trim()) {
      throw new InvalidOutlineError(`Outline entry ${index + 1} must have a non-empty title.`);
    }
    if (typeof candidate.level !== "number" || !Number.isInteger(candidate.level) || candidate.level < 1 || candidate.level > 6) {
      throw new InvalidOutlineError(`Outline entry ${index + 1} level must be an integer from 1 to 6.`);
    }
    if (typeof candidate.target !== "string" || !candidate.target.trim()) {
      throw new InvalidOutlineError(`Outline entry ${index + 1} must have a non-empty target.`);
    }
    return {
      title: candidate.title,
      level: candidate.level,
      target: candidate.target
    };
  });

  return { formatVersion: 1, docId, entries };
}

function pathsForActiveCapture(captureId: string) {
  return {
    rawHtmlPath: `rawdocs/${captureId}.html`,
    rawdocPath: `rawdocs/${captureId}.json`
  };
}

// ── KnowledgeStore ──────────────────────────────────────────────────────────

export class KnowledgeStore {
  private database?: DatabaseSync;
  private databaseIdentity?: StoreFileIdentity;
  private searchIndex?: ShardedSearchIndex;
  private initialization?: Promise<void>;

  constructor(
    private readonly root: string,
    private readonly options: StoreOptions = {}
  ) {}

  private get searchMode(): SearchMode {
    return this.options.search ?? "fts";
  }

  private publish(change: StoreChange): void {
    this.options.onChange?.(this.options.databaseCategory ?? "default", change);
  }

  private invalidateDocument(docId: string | null): void {
    this.publish({ topic: "annotations", docId });
    this.publish({ topic: "translations", docId, targetLang: null });
  }

  private get searchEnabled(): boolean {
    return this.searchMode !== "off";
  }

  private get hybridEnabled(): boolean {
    return this.searchMode === "hybrid" && this.options.embedder != null;
  }

  get retriever(): "sqlite_fts" | "hybrid" {
    return this.hybridEnabled ? "hybrid" : "sqlite_fts";
  }

  private get embedder(): KnowledgeEmbedder | undefined {
    return this.hybridEnabled ? this.options.embedder : undefined;
  }

  private get registeredCategories(): string[] {
    return this.options.categories ?? ["default", "bot"];
  }

  private assertRegisteredCategory(category: string): void {
    if (!this.registeredCategories.includes(category)) {
      throw new Error(`Category '${category}' is not registered. Registered categories: ${this.registeredCategories.join(", ")}`);
    }
    if (this.options.databaseCategory && category !== this.options.databaseCategory) {
      throw new Error(`Category '${category}' cannot be written to the '${this.options.databaseCategory}' database`);
    }
  }

  // ── lifecycle ──────────────────────────────────────────────────────────

  async ensure(): Promise<void> {
    if (this.initialization) {
      await this.initialization;
      if (this.database && this.databaseIdentity) {
        const currentIdentity = storeFileIdentity(this.databasePath);
        if (sameStoreFile(this.databaseIdentity, currentIdentity)) return;
        this.resetDatabaseHandles();
      }
    }

    const initialization = this.initialize();
    this.initialization = initialization;
    try {
      await initialization;
    } catch (error) {
      if (this.initialization === initialization) this.initialization = undefined;
      this.searchIndex?.close();
      this.searchIndex = undefined;
      this.database?.close();
      this.database = undefined;
      this.databaseIdentity = undefined;
      throw error;
    }
  }

  async close(): Promise<void> {
    await this.initialization?.catch(() => undefined);
    this.searchIndex?.close();
    this.searchIndex = undefined;
    this.database?.close();
    this.database = undefined;
    this.databaseIdentity = undefined;
    this.initialization = undefined;
  }

  private resetDatabaseHandles(): void {
    try {
      this.searchIndex?.close();
    } catch {
      // Keep going when a replaced file has already invalidated a cached connection.
    }
    this.searchIndex = undefined;
    try {
      this.database?.close();
    } catch {
      // Keep going when a replaced file has already invalidated a cached connection.
    }
    this.database = undefined;
    this.databaseIdentity = undefined;
    this.initialization = undefined;
  }

  private async initialize(): Promise<void> {
    if (!this.database) {
      await mkdir(dirname(this.databasePath), { recursive: true });
      this.ensureDatabase();
    }
    this.initializeSchema();
    this.ensureRegisteredCategories();
    this.ensureIndexes();
    this.searchIndex = new ShardedSearchIndex(
      this.options.searchDirectory ?? dirname(this.databasePath),
      this.options.searchFilePrefix ?? this.options.databaseCategory ?? "default"
    );
    await this.searchIndex.ensure();
  }

  private get databasePath(): string {
    return this.options.databasePath ?? join(this.root, "index.sqlite3");
  }

  private ensureDatabase(): void {
    if (this.database) return;
    this.database = new DatabaseSync(this.databasePath);
    this.databaseIdentity = storeFileIdentity(this.databasePath);
    this.database.exec("PRAGMA foreign_keys = ON");
  }

  private ensureIndexes(): void {
    this.database!.exec(`
      CREATE INDEX IF NOT EXISTS idx_items_type_state ON items(item_type, state);
      CREATE INDEX IF NOT EXISTS idx_items_category ON items(item_type, category);
      CREATE INDEX IF NOT EXISTS idx_items_identity_key ON items(identity_key);
      CREATE INDEX IF NOT EXISTS idx_item_aliases_lookup ON item_aliases(alias_type, alias_value);
      CREATE INDEX IF NOT EXISTS idx_rawdocs_item ON rawdocs(item_id);
      CREATE INDEX IF NOT EXISTS idx_documents_item ON documents(item_id);
      CREATE INDEX IF NOT EXISTS idx_collection_memberships_collection ON collection_memberships(collection_item_id);
      CREATE INDEX IF NOT EXISTS idx_collection_memberships_member ON collection_memberships(member_item_id);
      CREATE INDEX IF NOT EXISTS idx_batch_items_job ON batch_items(job_id);
      CREATE INDEX IF NOT EXISTS idx_batch_items_state ON batch_items(state);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_translation_parts_unit ON translation_parts(translation_id, part_index);
      CREATE INDEX IF NOT EXISTS idx_translation_parts_doc_lang_status ON translation_parts(doc_id, target_lang, status);
      CREATE INDEX IF NOT EXISTS idx_translations_doc_lang ON translations(doc_id, target_lang);
    `);
  }

  // ── schema initialization ──────────────────────────────────────────────

  private initializeSchema(): void {
    const userVersion = this.database!.prepare("PRAGMA user_version").get() as { user_version: number } | undefined;
    const currentVersion = userVersion?.user_version ?? 0;
    if (currentVersion === STORE_SCHEMA_VERSION) return;
    if (currentVersion !== 0 && (currentVersion < 20 || currentVersion > STORE_SCHEMA_VERSION)) {
      throw new Error(`Unsupported store schema version ${currentVersion}; expected ${STORE_SCHEMA_VERSION}`);
    }

    if (currentVersion !== 0) {
      this.database!.exec("BEGIN");
      try {
        let version = currentVersion;
        if (version === 20) {
          this.migrateStoreSchema20();
          version = 21;
        }
        if (version === 21) {
          this.migrateStoreSchema21();
          version = 22;
        }
        if (version !== STORE_SCHEMA_VERSION) {
          throw new Error(`Unsupported store schema version ${currentVersion}; expected ${STORE_SCHEMA_VERSION}`);
        }
        this.database!.exec(`PRAGMA user_version = ${STORE_SCHEMA_VERSION}`);
        this.database!.exec("COMMIT");
      } catch (error) {
        this.database!.exec("ROLLBACK");
        throw error;
      }
      return;
    }

    const existingTables = this.database!.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
    ).all() as Array<{ name: string }>;
    if (existingTables.length > 0) {
      throw new Error("Cannot initialize a schema-less store that already contains tables");
    }

    this.database!.exec("BEGIN");
    try {
      this.createTargetTables();
      this.database!.exec(`PRAGMA user_version = ${STORE_SCHEMA_VERSION}`);
      this.database!.exec("COMMIT");
    } catch (error) {
      this.database!.exec("ROLLBACK");
      throw error;
    }
  }

  private migrateStoreSchema20(): void {
    const annotationsTable = this.database!.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'annotations'"
    ).get();
    if (!annotationsTable) return;
    const columns = this.database!.prepare("PRAGMA table_info(annotations)").all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "status")) {
      this.database!.exec("ALTER TABLE annotations ADD COLUMN status TEXT");
    }
  }

  private migrateStoreSchema21(): void {
    this.createTranslationTables();
  }

  private createTranslationTables(): void {
    this.database!.exec(`
      CREATE TABLE IF NOT EXISTS translations (
        translation_id  TEXT PRIMARY KEY,
        doc_id          TEXT NOT NULL,
        item_id         TEXT NOT NULL,
        target_lang     TEXT NOT NULL,
        source_lang     TEXT,
        model           TEXT NOT NULL,
        prompt_version  TEXT NOT NULL,
        plan_hash       TEXT NOT NULL,
        plan_options_json TEXT NOT NULL DEFAULT '{}',
        unit_count      INTEGER NOT NULL DEFAULT 0,
        status          TEXT NOT NULL DEFAULT 'planned',
        error           TEXT,
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL,
        UNIQUE(doc_id, target_lang)
      );

      CREATE TABLE IF NOT EXISTS translation_parts (
        part_id             TEXT PRIMARY KEY,
        translation_id      TEXT NOT NULL,
        doc_id              TEXT NOT NULL,
        target_lang         TEXT NOT NULL,
        part_index          INTEGER NOT NULL,
        scope_section_id    TEXT,
        start_section_id    TEXT NOT NULL,
        end_section_id      TEXT NOT NULL,
        start_section_index INTEGER NOT NULL,
        end_section_index   INTEGER NOT NULL,
        section_ids_json    TEXT NOT NULL,
        source_hash         TEXT NOT NULL,
        source_chars        INTEGER NOT NULL,
        source_lang         TEXT,
        content             TEXT,
        content_format      TEXT NOT NULL DEFAULT 'blocks-v1',
        status              TEXT NOT NULL DEFAULT 'pending',
        origin              TEXT NOT NULL DEFAULT 'ai',
        attempts            INTEGER NOT NULL DEFAULT 0,
        error               TEXT,
        edited_at           TEXT,
        created_at          TEXT NOT NULL,
        updated_at          TEXT NOT NULL,
        FOREIGN KEY(translation_id) REFERENCES translations(translation_id) ON DELETE CASCADE
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_translation_parts_unit
        ON translation_parts(translation_id, part_index);
      CREATE INDEX IF NOT EXISTS idx_translation_parts_doc_lang_status
        ON translation_parts(doc_id, target_lang, status);
      CREATE INDEX IF NOT EXISTS idx_translations_doc_lang
        ON translations(doc_id, target_lang);
    `);
  }

  private ensureRegisteredCategories(): void {
    const rows = this.database!.prepare(
      "SELECT DISTINCT category FROM items WHERE category IS NOT NULL"
    ).all() as Array<{ category: string }>;
    const unregistered = rows.map((row) => row.category).filter((category) =>
      !this.registeredCategories.includes(category) ||
      Boolean(this.options.databaseCategory && category !== this.options.databaseCategory)
    );
    if (unregistered.length > 0) {
      throw new Error(`Stored categories do not match this database: ${unregistered.join(", ")}. Check KNOWLEDGE_CATEGORIES and the category database layout.`);
    }
  }

  private createTargetTables(): void {
    this.database!.exec(`
      CREATE TABLE IF NOT EXISTS items (
        item_id TEXT PRIMARY KEY,
        item_type TEXT NOT NULL CHECK(item_type IN ('document', 'collection')),
        source_type TEXT NOT NULL,
        identity_key TEXT,
        title TEXT,
        subtitle TEXT,
        creators_json TEXT NOT NULL DEFAULT '[]',
        language TEXT,
        tags_json TEXT NOT NULL DEFAULT '[]',
        category TEXT NOT NULL DEFAULT 'default',
        state TEXT NOT NULL DEFAULT 'empty',
        member_visibility_mode TEXT CHECK(member_visibility_mode IN ('hide_members', 'show_members')),
        active_capture_id TEXT,
        active_doc_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        parsed_at TEXT,
        reading_progress_json TEXT,
        content_hash TEXT,
        content_bytes INTEGER,
        section_count INTEGER,
        asset_count INTEGER
      );

      CREATE TABLE IF NOT EXISTS item_aliases (
        alias_id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        alias_type TEXT NOT NULL,
        alias_value TEXT NOT NULL,
        is_primary INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        UNIQUE(alias_type, alias_value),
        FOREIGN KEY(item_id) REFERENCES items(item_id)
      );

      CREATE TABLE IF NOT EXISTS rawdocs (
        capture_id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        source_uri TEXT NOT NULL,
        source_type TEXT NOT NULL,
        input_mode TEXT NOT NULL,
        content_type TEXT,
        content_length INTEGER,
        content_hash TEXT,
        content_ext TEXT NOT NULL DEFAULT 'html',
        page_title TEXT,
        captured_at TEXT,
        fetched_at TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY(item_id) REFERENCES items(item_id)
      );

      CREATE TABLE IF NOT EXISTS documents (
        doc_id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        capture_id TEXT NOT NULL,
        title TEXT NOT NULL,
        page_title TEXT,
        source_url TEXT,
        language TEXT,
        authors_json TEXT,
        published_at TEXT,
        parser_version TEXT NOT NULL,
        parser_method TEXT NOT NULL,
        parser_profile TEXT,
        content_hash TEXT,
        outline_path TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(item_id) REFERENCES items(item_id),
        FOREIGN KEY(capture_id) REFERENCES rawdocs(capture_id)
      );

      CREATE TABLE IF NOT EXISTS collection_memberships (
        membership_id TEXT PRIMARY KEY,
        collection_item_id TEXT NOT NULL,
        member_item_id TEXT NOT NULL,
        order_index INTEGER NOT NULL,
        depth INTEGER NOT NULL DEFAULT 0,
        parent_membership_id TEXT,
        inclusion_mode TEXT NOT NULL DEFAULT 'manual',
        inclusion_reason TEXT,
        source_rule_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(collection_item_id) REFERENCES items(item_id),
        FOREIGN KEY(member_item_id) REFERENCES items(item_id),
        UNIQUE(collection_item_id, member_item_id)
      );

      -- Persistent job state for collection imports and refresh workflows

      CREATE TABLE IF NOT EXISTS batch_jobs (
        job_id TEXT PRIMARY KEY,
        collection_id TEXT,
        source_page_url TEXT NOT NULL,
        mode TEXT NOT NULL,
        state TEXT NOT NULL,
        total_count INTEGER NOT NULL,
        saved_count INTEGER NOT NULL DEFAULT 0,
        skipped_count INTEGER NOT NULL DEFAULT 0,
        failed_count INTEGER NOT NULL DEFAULT 0,
        cancelled_count INTEGER NOT NULL DEFAULT 0,
        options_json TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT
      );

      CREATE TABLE IF NOT EXISTS batch_items (
        item_id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        collection_id TEXT,
        url TEXT NOT NULL,
        normalized_url TEXT,
        source TEXT,
        title_hint TEXT,
        state TEXT NOT NULL,
        rawdoc_id TEXT,
        doc_id TEXT,
        error_code TEXT,
        error_message TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(job_id) REFERENCES batch_jobs(job_id)
      );

      CREATE TABLE IF NOT EXISTS epub_metadata (
        item_id TEXT PRIMARY KEY,
        isbn TEXT,
        publisher TEXT,
        published_at TEXT,
        identifiers_json TEXT,
        cover_asset_id TEXT,
        chapter_count INTEGER DEFAULT 0,
        metadata_json TEXT,
        FOREIGN KEY(item_id) REFERENCES items(item_id)
      );

      CREATE TABLE IF NOT EXISTS annotations (
        annotation_id TEXT PRIMARY KEY,
        doc_id TEXT NOT NULL,
        section_id TEXT NOT NULL,
        type TEXT NOT NULL,
        text_ref TEXT,
        note TEXT,
        color TEXT,
        label TEXT,
        ai_model TEXT,
        summary_level TEXT,
        status TEXT,
        author_name TEXT NOT NULL DEFAULT 'convexwf',
        author_source TEXT NOT NULL DEFAULT 'legacy',
        author_color TEXT DEFAULT '#fff2a8',
        orphaned INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    this.createTranslationTables();
  }

  // ── item CRUD ──────────────────────────────────────────────────────────

  async listItems(
    sourceType?: string,
    limit = 50,
    filters: { category?: string; tag?: string } = {}
  ): Promise<{ items: (KnowledgeItem & { normalizedUrl?: string })[] }> {
    await this.ensure();
    const boundedLimit = Math.min(Math.max(Math.trunc(limit) || 50, 1), 500);
    let query = "SELECT i.* FROM items i WHERE i.item_type = 'document'";
    const params: string[] = [];
    if (sourceType) {
      query += " AND i.source_type = ?";
      params.push(sourceType);
    }
    if (filters.category) {
      query += " AND i.category = ?";
      params.push(filters.category);
    }
    if (filters.tag) {
      query += " AND EXISTS (SELECT 1 FROM json_each(i.tags_json) AS jt WHERE jt.value = ?)";
      params.push(filters.tag);
    }
    query += " ORDER BY COALESCE(i.parsed_at, i.updated_at) DESC LIMIT ?";
    params.push(String(boundedLimit));
    const rows = this.database!.prepare(query).all(...params) as unknown as ItemRow[];
    return {
      items: rows.map((row) => this.buildKnowledgeItem(row))
    };
  }

  async listReaderEntries(options: {
    sourceType?: string;
    tag?: string;
    page?: number;
    pageSize?: number;
  } = {}): Promise<ReaderListPage> {
    await this.ensure();
    const pageSize = Math.min(Math.max(Math.trunc(options.pageSize ?? 20) || 20, 1), 200);
    const requestedPage = Math.max(Math.trunc(options.page ?? 1) || 1, 1);
    const selects: string[] = [];
    const params: string[] = [];

    if (options.sourceType !== "collection") {
      let documentQuery = `SELECT i.item_id, i.item_type,
          COALESCE(json_extract(i.reading_progress_json, '$.updatedAt'), i.updated_at) AS sort_at
        FROM items i
        WHERE i.item_type = 'document'
          AND NOT EXISTS (
            SELECT 1 FROM collection_memberships cm WHERE cm.member_item_id = i.item_id
          )`;
      if (options.sourceType) {
        documentQuery += " AND i.source_type = ?";
        params.push(options.sourceType);
      }
      if (options.tag) {
        documentQuery += " AND EXISTS (SELECT 1 FROM json_each(i.tags_json) AS jt WHERE jt.value = ?)";
        params.push(options.tag);
      }
      selects.push(documentQuery);
    }

    if (!options.sourceType || options.sourceType === "collection") {
      selects.push(`SELECT i.item_id, i.item_type,
        COALESCE(json_extract(i.reading_progress_json, '$.updatedAt'), i.updated_at) AS sort_at
        FROM items i WHERE i.item_type = 'collection'`);
    }

    const unionQuery = selects.join(" UNION ALL ");
    const total = (this.database!.prepare(
      `SELECT COUNT(*) AS count FROM (${unionQuery})`
    ).get(...params) as { count: number }).count;
    const totalPages = Math.max(Math.ceil(total / pageSize), 1);
    const page = Math.min(requestedPage, totalPages);
    const offset = (page - 1) * pageSize;
    const pageRows = this.database!.prepare(
      `${unionQuery} ORDER BY sort_at DESC, item_id ASC LIMIT ? OFFSET ?`
    ).all(...params, String(pageSize), String(offset)) as Array<{
      item_id: string;
      item_type: "document" | "collection";
    }>;

    const documentIds = pageRows.filter((row) => row.item_type === "document").map((row) => row.item_id);
    const documents = documentIds.length > 0
      ? this.database!.prepare(
        `SELECT * FROM items WHERE item_id IN (${documentIds.map(() => "?").join(", ")})`
      ).all(...documentIds) as unknown as ItemRow[]
      : [];
    const documentsById = new Map(documents.map((row) => [row.item_id, this.buildKnowledgeItem(row)]));
    const collectionsById = new Map(pageRows
      .filter((row) => row.item_type === "collection")
      .map((row) => [row.item_id, this.loadCollectionSummary(row.item_id)]));
    const entries: ReaderListPageEntry[] = [];
    for (const row of pageRows) {
      if (row.item_type === "collection") {
        const collection = collectionsById.get(row.item_id);
        if (collection) entries.push({ kind: "collection", collection });
      } else {
        const item = documentsById.get(row.item_id);
        if (item) entries.push({ kind: "standalone", item });
      }
    }

    return { entries, page, pageSize, total };
  }

  async listTags(category?: string): Promise<Array<{ tag: string; count: number }>> {
    await this.ensure();
    const sql = category
      ? `SELECT jt.value AS tag, COUNT(*) AS count
         FROM items i, json_each(i.tags_json) AS jt
         WHERE i.item_type = 'document' AND i.category = ?
         GROUP BY jt.value ORDER BY count DESC, tag ASC`
      : `SELECT jt.value AS tag, COUNT(*) AS count
         FROM items i, json_each(i.tags_json) AS jt
         WHERE i.item_type = 'document'
         GROUP BY jt.value ORDER BY count DESC, tag ASC`;
    const rows = (category ? this.database!.prepare(sql).all(category) : this.database!.prepare(sql).all()) as Array<{ tag: string; count: number }>;
    return rows.filter((row) => typeof row.tag === "string" && row.tag.length > 0);
  }

  async loadItem(itemId: string): Promise<KnowledgeItem | undefined> {
    await this.ensure();
    const row = this.database!.prepare("SELECT * FROM items WHERE item_id = ?").get(itemId) as unknown as ItemRow | undefined;
    return row ? this.buildKnowledgeItem(row) : undefined;
  }

  async loadReadingProgress(itemId: string): Promise<{
    itemId: string;
    progress: ReadingProgressSnapshot | null;
  } | undefined> {
    await this.ensure();
    const row = this.database!.prepare(
      "SELECT item_type, reading_progress_json FROM items WHERE item_id = ?"
    ).get(itemId) as { item_type: string; reading_progress_json: string | null } | undefined;
    if (!row || row.item_type !== "document") return undefined;
    return { itemId, progress: readingProgressFromJson(row.reading_progress_json) };
  }

  async updateReadingProgress(
    itemId: string,
    sectionId: string | null,
    expectedRevision: number
  ): Promise<
    | { status: "updated"; itemId: string; progress: ReadingProgressSnapshot }
    | { status: "conflict"; itemId: string; progress: ReadingProgressSnapshot | null }
    | undefined
  > {
    await this.ensure();
    try {
      return this.updateReadingProgressTransaction(itemId, sectionId, expectedRevision);
    } catch (error) {
      if (!isRetryableDatabaseHandleError(error)) throw error;
      this.resetDatabaseHandles();
      await this.ensure();
      return this.updateReadingProgressTransaction(itemId, sectionId, expectedRevision);
    }
  }

  private updateReadingProgressTransaction(
    itemId: string,
    sectionId: string | null,
    expectedRevision: number
  ):
    | { status: "updated"; itemId: string; progress: ReadingProgressSnapshot }
    | { status: "conflict"; itemId: string; progress: ReadingProgressSnapshot | null }
    | undefined {
    return withImmediateTransaction(this.database!, () => {
      const row = this.database!.prepare(
        "SELECT item_type, reading_progress_json FROM items WHERE item_id = ?"
      ).get(itemId) as { item_type: string; reading_progress_json: string | null } | undefined;
      if (!row || row.item_type !== "document") return undefined;

      const current = readingProgressFromJson(row.reading_progress_json);
      const currentRevision = current?.revision ?? 0;
      if (currentRevision !== expectedRevision) {
        return { status: "conflict", itemId, progress: current };
      }

      const progress: ReadingProgressSnapshot = {
        schemaVersion: 1,
        sectionId,
        updatedAt: new Date().toISOString(),
        revision: currentRevision + 1
      };
      this.database!.prepare(
        "UPDATE items SET reading_progress_json = ? WHERE item_id = ?"
      ).run(JSON.stringify(progress), itemId);
      return { status: "updated", itemId, progress };
    });
  }

  async loadItemDetail(itemId: string): Promise<{
    item: KnowledgeItem;
    rawdoc?: RawDoc;
    document?: KnowledgeDocument;
    collectionIds?: string[];
  }> {
    await this.ensure();
    const row = this.database!.prepare("SELECT * FROM items WHERE item_id = ?").get(itemId) as unknown as ItemRow | undefined;
    if (!row) throw new Error("Item not found");
    const item = this.buildKnowledgeItem(row);
    let rawdoc: RawDoc | undefined;
    let document: KnowledgeDocument | undefined;
    if (row.active_capture_id) {
      rawdoc = await this.readJson<RawDoc>(`rawdocs/${row.active_capture_id}.json`).catch(() => undefined);
    }
    if (row.active_doc_id) {
      document = await this.readJson<KnowledgeDocument>(`documents/${row.active_doc_id}.json`).catch(() => undefined);
    }
    const collectionRows = this.database!.prepare(
      "SELECT collection_item_id FROM collection_memberships WHERE member_item_id = ?"
    ).all(itemId as string) as unknown as { collection_item_id: string }[];
    return {
      item,
      rawdoc,
      document,
      collectionIds: collectionRows.map((r) => r.collection_item_id)
    };
  }

  async deleteItem(
    itemId: string,
    mode: KnowledgeItemDeleteMode
  ): Promise<KnowledgeItemDeleteResponse> {
    await this.ensure();
    const row = this.database!.prepare("SELECT * FROM items WHERE item_id = ?").get(itemId) as unknown as ItemRow | undefined;
    if (!row) throw new Error("Item not found");
    return mode === "remove" ? this.removeItem(row) : this.purgeItem(row);
  }

  private async removeItem(row: ItemRow): Promise<KnowledgeItemDeleteResponse> {
    if (!row.active_doc_id) {
      return {
        itemId: row.item_id,
        deleted: false,
        mode: "remove",
        previousState: row.state as "captured" | "parsed",
        currentState: "captured",
        deletedFiles: []
      };
    }
    const now = new Date().toISOString();
    const deletedFiles = await this.deleteDerivedArtifacts(row.active_doc_id);
    this.database!.exec("BEGIN");
    try {
      this.database!.prepare("DELETE FROM annotations WHERE doc_id = ?").run(row.active_doc_id);
      this.database!.prepare("DELETE FROM translations WHERE doc_id = ?").run(row.active_doc_id);
      this.database!.prepare("DELETE FROM documents WHERE doc_id = ?").run(row.active_doc_id);
      this.database!.prepare(
        "UPDATE items SET active_doc_id = NULL, state = 'captured', updated_at = ?, parsed_at = NULL WHERE item_id = ?"
      ).run(now, row.item_id);
      this.database!.exec("COMMIT");
    } catch (error) {
      this.database!.exec("ROLLBACK");
      throw error;
    }
    this.invalidateDocument(row.active_doc_id);
    await this.searchIndex!.deleteDocument(row.item_id, row.active_doc_id);
    return {
      itemId: row.item_id,
      deleted: true,
      mode: "remove",
      previousState: "parsed",
      currentState: "captured",
      deletedFiles,
      removedDocId: row.active_doc_id
    };
  }

  private async purgeItem(row: ItemRow): Promise<KnowledgeItemDeleteResponse> {
    const deletedFiles: string[] = [];
    if (row.active_doc_id) {
      deletedFiles.push(...await this.deleteAssetsForDoc(row.active_doc_id));
      deletedFiles.push(...await this.deleteDerivedArtifacts(row.active_doc_id));
    }
    if (row.active_capture_id) {
      deletedFiles.push(...await this.deleteCaptureArtifacts(row.active_capture_id));
    }
    this.database!.exec("BEGIN");
    try {
      this.database!.prepare("DELETE FROM item_aliases WHERE item_id = ?").run(row.item_id);
      this.database!.prepare("DELETE FROM epub_metadata WHERE item_id = ?").run(row.item_id);
      this.database!.prepare("DELETE FROM collection_memberships WHERE member_item_id = ? OR collection_item_id = ?").run(row.item_id, row.item_id);
      if (row.active_doc_id) {
        this.database!.prepare("DELETE FROM annotations WHERE doc_id = ?").run(row.active_doc_id);
        this.database!.prepare("DELETE FROM translations WHERE doc_id = ?").run(row.active_doc_id);
        this.database!.prepare("DELETE FROM documents WHERE doc_id = ?").run(row.active_doc_id);
      }
      if (row.active_capture_id) {
        this.database!.prepare("DELETE FROM rawdocs WHERE capture_id = ?").run(row.active_capture_id);
      }
      this.database!.prepare("DELETE FROM items WHERE item_id = ?").run(row.item_id);
      this.database!.exec("COMMIT");
    } catch (error) {
      this.database!.exec("ROLLBACK");
      throw error;
    }
    if (row.active_doc_id) {
      this.invalidateDocument(row.active_doc_id);
      await this.searchIndex!.deleteDocument(row.item_id, row.active_doc_id);
    }
    return {
      itemId: row.item_id,
      deleted: true,
      mode: "purge",
      previousState: row.active_doc_id ? "parsed" : "captured",
      currentState: "empty",
      deletedFiles,
      removedDocId: row.active_doc_id ?? undefined,
      removedRawdocId: row.active_capture_id ?? undefined
    };
  }

  // ── alias helpers ──────────────────────────────────────────────────────

  private findItemByAlias(aliasType: string, aliasValue: string): ItemRow | undefined {
    const aliasRow = this.database!.prepare(
      "SELECT item_id FROM item_aliases WHERE alias_type = ? AND alias_value = ?"
    ).get(aliasType, aliasValue) as { item_id: string } | undefined;
    if (!aliasRow) return undefined;
    return this.database!.prepare("SELECT * FROM items WHERE item_id = ?").get(aliasRow.item_id) as unknown as ItemRow | undefined;
  }

  private findItemByUrlLikeAlias(inputUrl: string): ItemRow | undefined {
    const normalized = normalizeUrlForKnowledge(inputUrl);
    return this.findItemByAlias("normalized_url", normalized)
      ?? this.findItemByAlias("canonical_url", normalized)
      ?? this.findItemByAlias("canonical_url", inputUrl)
      ?? this.findItemByAlias("original_url", normalized)
      ?? this.findItemByAlias("original_url", inputUrl);
  }

  private upsertAlias(itemId: string, aliasType: string, aliasValue: string, isPrimary: boolean): void {
    this.database!.prepare(`
      INSERT INTO item_aliases (alias_id, item_id, alias_type, alias_value, is_primary, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(alias_type, alias_value) DO UPDATE SET
        item_id = excluded.item_id,
        is_primary = excluded.is_primary
    `).run(makeId(), itemId, aliasType, aliasValue, isPrimary ? 1 : 0, new Date().toISOString());
  }

  private loadAliasInfo(itemId: string): ItemAliasInfo {
    const rows = this.database!.prepare(
      "SELECT alias_type, alias_value FROM item_aliases WHERE item_id = ?"
    ).all(itemId) as unknown as Pick<ItemAliasRow, "alias_type" | "alias_value">[];
    const info: ItemAliasInfo = {};
    for (const row of rows) {
      switch (row.alias_type) {
        case "normalized_url":
          info.normalizedUrl = row.alias_value;
          break;
        case "original_url":
          info.originalUrl = row.alias_value;
          break;
        case "canonical_url":
          info.canonicalUrl = row.alias_value;
          break;
        case "root_url":
          info.rootUrl = row.alias_value;
          break;
        case "normalized_root_url":
          info.normalizedRootUrl = row.alias_value;
          break;
        default:
          break;
      }
    }
    return info;
  }

  private loadActiveDocumentInfo(docId: string | null): ActiveDocumentInfo | undefined {
    if (!docId) return undefined;
    const row = this.database!.prepare(
      "SELECT page_title, title AS content_title FROM documents WHERE doc_id = ?"
    ).get(docId) as ActiveDocumentInfo | undefined;
    return row;
  }

  private buildKnowledgeItem(row: ItemRow): KnowledgeItem {
    const aliases = this.loadAliasInfo(row.item_id);
    const documentInfo = this.loadActiveDocumentInfo(row.active_doc_id);
    const contentTitle = documentInfo?.content_title ?? row.title ?? null;
    const pageTitle = documentInfo?.page_title ?? row.title ?? null;
    const normalizedUrl = aliases.normalizedUrl;
    return toKnowledgeItem(row, {
      normalizedUrl,
      originalUrl: aliases.originalUrl,
      canonicalUrl: aliases.canonicalUrl,
      pageTitle,
      contentTitle,
      displayTitle: pageTitle || contentTitle || (normalizedUrl ? tryHostnameTitle(normalizedUrl) : row.item_id)
    });
  }

  private resolveSearchNormalizedUrl(chunk: SearchChunkRow): string | undefined {
    if (chunk.normalized_url) return chunk.normalized_url;
    if (chunk.source_type === "url" || chunk.source_type === "singlefile_html") {
      return chunk.source_url ?? undefined;
    }
    return chunk.item_id;
  }

  // ── save (captured web item) ───────────────────────────────────────────

  async save(params: {
    normalizedUrl: string;
    html: string;
    rawdoc: RawDoc;
    document: KnowledgeDocument;
    markdown: string;
    category?: string;
    collectionMember?: {
      collectionId: string;
      orderIndex?: number;
      depth?: number;
      source?: string;
    };
  }): Promise<ReturnType<typeof pathsFor>> {
    await this.ensure();
    const normalized = normalizeUrlForKnowledge(params.normalizedUrl);
    const hash = urlHash(normalized);
    const itemId = `url:sha256:${hash}`;
    const previous = this.findItemByAlias("normalized_url", normalized);
    const category = params.category ?? this.options.databaseCategory ?? "default";
    this.assertRegisteredCategory(category);
    const captureId = params.rawdoc.rawdoc_id; // keep rawdoc_id for file storage
    const docId = params.document.doc_id;
    const paths = pathsFor(docId, captureId);
    const parserInfo = parserInfoFor(params.document, params.rawdoc);
    const now = new Date().toISOString();
    const contentHash = sha256(params.markdown);
    const authorsJson = JSON.stringify(params.document.meta.authors ?? []);
    const rawMetadata = params.rawdoc.metadata ?? {};
    const contentTitle = params.document.meta.title;
    const pageTitle = pageTitleFor(params.document, params.rawdoc);
    const sourceUrl = (params.document.meta.source.url ?? params.rawdoc.source_uri) || normalized;
    const originalUrl = typeof rawMetadata.originalUrl === "string" ? rawMetadata.originalUrl : params.rawdoc.source_uri;
    const canonicalUrl = typeof rawMetadata.canonicalUrl === "string" ? rawMetadata.canonicalUrl : null;
    const replacedDocId = previous?.active_doc_id && previous.active_doc_id !== docId
      ? previous.active_doc_id : undefined;
    const replacedCaptureId = previous?.active_capture_id && previous.active_capture_id !== captureId
      ? previous.active_capture_id : undefined;
    let chunksToIndex: SearchChunkRecord[] = [];

    await Promise.all([
      this.writeText(paths.rawHtmlPath, params.html),
      this.writeJson(paths.rawdocPath, params.rawdoc),
      this.writeJson(paths.documentPath, params.document),
      this.writeJsonIfMissing(outlinePathFor(docId), initialOutlineFor(params.document)),
      this.writeText(paths.markdownPath, params.markdown)
    ]);
    const packageEntries = await this.buildPackageEntries(
      params.document,
      params.markdown,
      outlinePathFor(docId)
    );

    this.database!.exec("BEGIN");
    try {
      // items
      const nowIso = now;
      this.database!.prepare(`
        INSERT INTO items (item_id, item_type, source_type, identity_key, title, creators_json, language, tags_json, category, state, active_capture_id, active_doc_id, created_at, updated_at, parsed_at)
        VALUES (?, 'document', ?, ?, ?, ?, ?, ?, ?, 'parsed', ?, ?, ?, ?, ?)
        ON CONFLICT(item_id) DO UPDATE SET
          source_type = excluded.source_type,
          identity_key = excluded.identity_key,
          title = excluded.title,
          creators_json = excluded.creators_json,
          language = excluded.language,
          tags_json = excluded.tags_json,
          category = excluded.category,
          state = 'parsed',
          active_capture_id = excluded.active_capture_id,
          active_doc_id = excluded.active_doc_id,
          updated_at = excluded.updated_at,
          parsed_at = excluded.parsed_at
      `).run(
        itemId, params.rawdoc.source_type, hash, pageTitle, authorsJson,
        params.document.meta.language ?? null, JSON.stringify(params.document.meta.tags ?? []),
        category,
        captureId, docId,
        previous?.created_at ?? nowIso, nowIso, nowIso
      );

      // aliases — on reparse, only update the primary normalized_url alias
      // to avoid accumulating stale canonical/original URL aliases
      this.upsertAlias(itemId, "normalized_url", normalized, true);
      if (canonicalUrl) {
        this.upsertAlias(itemId, "canonical_url", canonicalUrl, false);
      }
      if (originalUrl) {
        this.upsertAlias(itemId, "original_url", originalUrl, false);
      }

      // rawdocs
      this.database!.prepare(`
        INSERT INTO rawdocs (capture_id, item_id, source_uri, source_type, input_mode, content_type, content_length, content_hash, content_ext, page_title, captured_at, fetched_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'html', ?, ?, ?, ?)
        ON CONFLICT(capture_id) DO UPDATE SET
          item_id = excluded.item_id,
          source_uri = excluded.source_uri,
          source_type = excluded.source_type,
          input_mode = excluded.input_mode,
          content_type = excluded.content_type,
          content_length = excluded.content_length,
          content_hash = excluded.content_hash,
          page_title = excluded.page_title,
          captured_at = excluded.captured_at,
          fetched_at = excluded.fetched_at
      `).run(
        captureId, itemId, params.rawdoc.source_uri, params.rawdoc.source_type,
        (rawMetadata.inputMode as string) ?? "browser_html",
        params.rawdoc.content_type ?? null, params.rawdoc.content_length ?? null,
        params.html ? sha256(params.html) : null,
        pageTitle, params.rawdoc.fetch_time ?? null, nowIso, nowIso
      );

      // documents
      this.database!.prepare(`
        INSERT INTO documents (doc_id, item_id, capture_id, title, page_title, source_url, language, authors_json, published_at, parser_version, parser_method, parser_profile, content_hash, outline_path, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(doc_id) DO UPDATE SET
          item_id = excluded.item_id,
          capture_id = excluded.capture_id,
          title = excluded.title,
          page_title = excluded.page_title,
          source_url = excluded.source_url,
          language = excluded.language,
          authors_json = excluded.authors_json,
          published_at = excluded.published_at,
          parser_version = excluded.parser_version,
          parser_method = excluded.parser_method,
          parser_profile = excluded.parser_profile,
          content_hash = excluded.content_hash,
          outline_path = excluded.outline_path,
          updated_at = excluded.updated_at
      `).run(
        docId, itemId, captureId, contentTitle, pageTitle, sourceUrl,
        params.document.meta.language ?? null, authorsJson,
        params.document.meta.published_at ?? null,
        parserInfo.version, parserInfo.method, parserInfo.profile, contentHash, outlinePathFor(docId), nowIso, nowIso
      );

      this.storePackageFingerprint(
        itemId,
        packageEntries,
        params.document.sections.length
      );

      // chunks
      if (this.searchEnabled) {
        chunksToIndex = this.replaceChunks(params.document, params.rawdoc, itemId, captureId, parserInfo, nowIso);
      }

      if (params.collectionMember) {
        this.upsertCollectionMembershipWithinTransaction(
          params.collectionMember,
          itemId,
          nowIso
        );
      }

      // Cleanup replaced versions
      if (replacedDocId && replacedDocId !== docId) {
        this.replaceActiveDocument(replacedDocId, docId);
      }
      if (replacedCaptureId && replacedCaptureId !== captureId) {
        this.database!.prepare("DELETE FROM rawdocs WHERE capture_id = ?").run(replacedCaptureId);
      }

      this.database!.exec("COMMIT");
    } catch (error) {
      this.database!.exec("ROLLBACK");
      throw error;
    }

    await this.finishDocumentReplacement(itemId, docId, chunksToIndex, replacedDocId);
    await this.embedAndStore(this.embeddingInputs(chunksToIndex));

    if (replacedDocId && replacedDocId !== docId) {
      await this.deleteDerivedArtifacts(replacedDocId);
    }
    if (replacedCaptureId && replacedCaptureId !== captureId) {
      await this.deleteCaptureArtifacts(replacedCaptureId);
    }

    return paths;
  }

  // ── save import (file-based documents) ─────────────────────────────────

  async saveImportItem(params: {
    itemId: string;
    sourceType: "pdf" | "epub" | "markdown" | "singlefile_html" | "url";
    sourceUri: string;
    originalUrl?: string;
    urlAlias?: string;
    inputMode?: "file_import" | "structured_import";
    rawdocId: string;
    rawdoc?: RawDoc;
    rawContentPath: string | Buffer;
    document: KnowledgeDocument;
    markdown: string;
    pageTitle?: string;
    language?: string;
    creators?: string[];
    tags?: string[];
    identityHash?: string;
    content?: string | Buffer;
    contentExt?: string;
    epubMetadata?: EpubMetadataInput;
    category?: string;
    createdAt?: string;
    updatedAt?: string;
    parsedAt?: string | null;
  }): Promise<{
    knowledgeItem: KnowledgeItem;
    rawdoc: RawDoc;
    document: KnowledgeDocument;
    markdown: string;
    saved: true;
    paths: { rawContentPath: string; rawdocPath: string; documentPath: string; markdownPath: string };
  }> {
    await this.ensure();
    const captureId = params.rawdocId;
    const docId = params.document.doc_id;
    const paths = pathsFor(docId, captureId);
    const parserInfo = parserInfoFor(params.document, {} as RawDoc);
    const now = new Date().toISOString();
    const contentHash = sha256(params.markdown);
    const creators = params.creators ?? params.document.meta.authors ?? [];
    const language = params.language ?? params.document.meta.language ?? null;
    const tags = params.tags ?? params.document.meta.tags ?? [];
    const authorsJson = JSON.stringify(creators);
    const storedContentExt = sanitizeExtension(params.contentExt ?? contentExtension(params.sourceType));
    const contentBytes = params.content == null
      ? undefined
      : Buffer.isBuffer(params.content) ? params.content : Buffer.from(params.content);
    const previous = this.database!.prepare("SELECT * FROM items WHERE item_id = ?").get(params.itemId) as unknown as ItemRow | undefined;
    const category = params.category ?? this.options.databaseCategory ?? "default";
    this.assertRegisteredCategory(category);
    const replacedDocId = previous?.active_doc_id && previous.active_doc_id !== docId
      ? previous.active_doc_id : undefined;
    const replacedCaptureId = previous?.active_capture_id && previous.active_capture_id !== captureId
      ? previous.active_capture_id : undefined;
    let chunksToIndex: SearchChunkRecord[] = [];

    const rawdoc = params.rawdoc ?? {
      rawdoc_id: captureId,
      source_type: params.sourceType,
      source_uri: params.sourceUri,
      fetch_time: now
    };
    await Promise.all([
      this.writeJson(paths.rawdocPath, rawdoc),
      this.writeJson(paths.documentPath, params.document),
      this.writeJsonIfMissing(outlinePathFor(docId), initialOutlineFor(params.document)),
      this.writeText(paths.markdownPath, params.markdown),
      // Save raw content for reparse (file-based import)
      ...(contentBytes
        ? [this.writeBuffer(`rawdocs/${captureId}.${storedContentExt}`, contentBytes)]
        : [])
    ]);
    const packageEntries = await this.buildPackageEntries(
      params.document,
      params.markdown,
      outlinePathFor(docId)
    );

    this.database!.exec("BEGIN");
    try {
      this.database!.prepare(`
        INSERT INTO items (item_id, item_type, source_type, identity_key, title, creators_json, language, tags_json, category, state, active_capture_id, active_doc_id, created_at, updated_at, parsed_at)
        VALUES (?, 'document', ?, ?, ?, ?, ?, ?, ?, 'parsed', ?, ?, ?, ?, ?)
        ON CONFLICT(item_id) DO UPDATE SET
          source_type = excluded.source_type,
          title = excluded.title,
          creators_json = excluded.creators_json,
          language = excluded.language,
          tags_json = excluded.tags_json,
          category = excluded.category,
          state = 'parsed',
          active_capture_id = excluded.active_capture_id,
          active_doc_id = excluded.active_doc_id,
          updated_at = excluded.updated_at,
          parsed_at = excluded.parsed_at
      `).run(
        params.itemId, params.sourceType, params.identityHash ?? null, params.pageTitle ?? params.document.meta.title,
        authorsJson, language, JSON.stringify(tags), category,
        captureId, docId, params.createdAt ?? previous?.created_at ?? now,
        params.updatedAt ?? now, params.parsedAt === undefined ? now : params.parsedAt
      );

      this.database!.prepare(`
        INSERT INTO rawdocs (capture_id, item_id, source_uri, source_type, input_mode, content_type, content_length, content_hash, content_ext, page_title, captured_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(capture_id) DO UPDATE SET
          item_id = excluded.item_id,
          source_uri = excluded.source_uri,
          source_type = excluded.source_type,
          content_type = excluded.content_type,
          content_length = excluded.content_length,
          content_hash = excluded.content_hash,
          content_ext = excluded.content_ext,
          page_title = excluded.page_title,
          captured_at = excluded.captured_at
      `).run(
        captureId, params.itemId, params.sourceUri, params.sourceType, params.inputMode ?? "file_import",
        params.rawdoc?.content_type ?? null,
        contentBytes?.byteLength ?? params.rawdoc?.content_length ?? null,
        contentBytes ? sha256Buffer(contentBytes) : null,
        storedContentExt,
        params.pageTitle ?? null, now, now
      );

      this.database!.prepare(`
        INSERT INTO documents (doc_id, item_id, capture_id, title, page_title, source_url, language, authors_json, published_at, parser_version, parser_method, parser_profile, content_hash, outline_path, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(doc_id) DO UPDATE SET
          item_id = excluded.item_id,
          capture_id = excluded.capture_id,
          title = excluded.title,
          page_title = excluded.page_title,
          language = excluded.language,
          authors_json = excluded.authors_json,
          parser_version = excluded.parser_version,
          parser_method = excluded.parser_method,
          parser_profile = excluded.parser_profile,
          content_hash = excluded.content_hash,
          outline_path = excluded.outline_path,
          updated_at = excluded.updated_at
      `).run(
        docId, params.itemId, captureId, params.document.meta.title,
        params.pageTitle ?? null, params.sourceUri, language, authorsJson, params.document.meta.published_at ?? null,
        parserInfo.version, parserInfo.method, parserInfo.profile, contentHash, outlinePathFor(docId), now, now
      );

      if (params.sourceType === "url" || params.sourceType === "singlefile_html") {
        const normalizedUrl = normalizeUrlForKnowledge(params.sourceUri);
        this.upsertAlias(params.itemId, "normalized_url", normalizedUrl, true);
      }
      if (params.urlAlias) {
        const normalizedUrl = normalizeUrlForKnowledge(params.urlAlias);
        this.upsertAlias(params.itemId, "normalized_url", normalizedUrl, true);
        this.upsertAlias(params.itemId, "canonical_url", params.urlAlias, false);
        if (params.originalUrl && params.originalUrl !== params.urlAlias) {
          this.upsertAlias(params.itemId, "original_url", params.originalUrl, false);
        }
      } else {
        this.upsertAlias(params.itemId, "file_path", params.sourceUri, true);
      }

      chunksToIndex = this.replaceChunks(params.document, { rawdoc_id: captureId, source_type: params.sourceType } as RawDoc, params.itemId, captureId, parserInfo, now);

      this.storePackageFingerprint(
        params.itemId,
        packageEntries,
        params.document.sections.length
      );

      // Cleanup replaced versions
      if (replacedDocId) {
        this.replaceActiveDocument(replacedDocId, docId);
      }
      if (replacedCaptureId) {
        this.database!.prepare("DELETE FROM rawdocs WHERE capture_id = ?").run(replacedCaptureId);
      }

      if (params.epubMetadata) {
        this.upsertEpubMetadata(params.itemId, params.epubMetadata);
      }

      this.database!.exec("COMMIT");
    } catch (error) {
      this.database!.exec("ROLLBACK");
      throw error;
    }

    await this.finishDocumentReplacement(params.itemId, docId, chunksToIndex, replacedDocId);
    await this.embedAndStore(this.embeddingInputs(chunksToIndex));

    // Remove files belonging to replaced versions, same as save().
    if (replacedDocId && replacedDocId !== docId) {
      await this.deleteDerivedArtifacts(replacedDocId);
    }
    if (replacedCaptureId && replacedCaptureId !== captureId) {
      await this.deleteCaptureArtifacts(replacedCaptureId);
    }

    const item = this.buildKnowledgeItem(
      this.database!.prepare("SELECT * FROM items WHERE item_id = ?").get(params.itemId) as unknown as ItemRow
    );
    const returnedRawdoc: RawDoc = rawdoc;
    const storedRawContentPath = params.content != null
      ? `rawdocs/${captureId}.${storedContentExt}`
      : String(params.rawContentPath);
    return {
      knowledgeItem: item!,
      rawdoc: returnedRawdoc,
      document: params.document,
      markdown: params.markdown,
      saved: true,
      paths: { rawContentPath: storedRawContentPath, rawdocPath: paths.rawdocPath, documentPath: paths.documentPath, markdownPath: paths.markdownPath }
    };
  }

  // ── reparse ────────────────────────────────────────────────────────────

  async saveReparseResult(params: {
    itemId: string;
    sourceType: string;
    sourceUri: string;
    rawdocId: string;
    rawdoc: RawDoc;
    document: KnowledgeDocument;
    markdown: string;
    pageTitle?: string;
    language?: string;
    creators?: string[];
    tags?: string[];
    identityHash?: string;
    epubMetadata?: EpubMetadataInput;
  }): Promise<{
    knowledgeItem: KnowledgeItem;
    rawdoc: RawDoc;
    document: KnowledgeDocument;
    markdown: string;
    saved: true;
    paths: { rawContentPath: string; rawdocPath: string; documentPath: string; markdownPath: string };
  }> {
    await this.ensure();
    const captureId = params.rawdocId;
    const docId = params.document.doc_id;
    const paths = pathsFor(docId, captureId);
    const parserInfo = parserInfoFor(params.document, {} as RawDoc);
    const now = new Date().toISOString();
    const contentHash = sha256(params.markdown);
    const creators = params.creators ?? params.document.meta.authors ?? [];
    const language = params.language ?? params.document.meta.language ?? null;
    const tags = params.tags ?? params.document.meta.tags ?? [];
    const authorsJson = JSON.stringify(creators);
    const previous = this.database!.prepare("SELECT * FROM items WHERE item_id = ?").get(params.itemId) as unknown as ItemRow | undefined;
    const category = previous?.category ?? this.options.databaseCategory ?? "default";
    this.assertRegisteredCategory(category);
    const replacedDocId = previous?.active_doc_id && previous.active_doc_id !== docId
      ? previous.active_doc_id : undefined;
    let chunksToIndex: SearchChunkRecord[] = [];

    // Write updated derived files only — raw content is already on disk unchanged.
    await Promise.all([
      this.writeJson(paths.rawdocPath, params.rawdoc),
      this.writeJson(paths.documentPath, params.document),
      this.writeJsonIfMissing(outlinePathFor(docId), initialOutlineFor(params.document)),
      this.writeText(paths.markdownPath, params.markdown)
    ]);
    const packageEntries = await this.buildPackageEntries(
      params.document,
      params.markdown,
      outlinePathFor(docId)
    );

    this.database!.exec("BEGIN");
    try {
      this.database!.prepare(`
        INSERT INTO items (item_id, item_type, source_type, identity_key, title, creators_json, language, tags_json, category, state, active_capture_id, active_doc_id, created_at, updated_at, parsed_at)
        VALUES (?, 'document', ?, ?, ?, ?, ?, ?, ?, 'parsed', ?, ?, ?, ?, ?)
        ON CONFLICT(item_id) DO UPDATE SET
          source_type = excluded.source_type,
          title = excluded.title,
          creators_json = excluded.creators_json,
          language = excluded.language,
          tags_json = excluded.tags_json,
          state = 'parsed',
          active_capture_id = excluded.active_capture_id,
          active_doc_id = excluded.active_doc_id,
          updated_at = excluded.updated_at,
          parsed_at = excluded.parsed_at
      `).run(
        params.itemId, params.sourceType, params.identityHash ?? null, params.pageTitle ?? params.document.meta.title,
        authorsJson, language, JSON.stringify(tags), category,
        captureId, docId, previous?.created_at ?? now, now, now
      );

      this.database!.prepare(`
        INSERT INTO documents (doc_id, item_id, capture_id, title, page_title, source_url, language, authors_json, published_at, parser_version, parser_method, parser_profile, content_hash, outline_path, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(doc_id) DO UPDATE SET
          item_id = excluded.item_id,
          capture_id = excluded.capture_id,
          title = excluded.title,
          page_title = excluded.page_title,
          language = excluded.language,
          authors_json = excluded.authors_json,
          parser_version = excluded.parser_version,
          parser_method = excluded.parser_method,
          parser_profile = excluded.parser_profile,
          content_hash = excluded.content_hash,
          outline_path = excluded.outline_path,
          updated_at = excluded.updated_at
      `).run(
        docId, params.itemId, captureId, params.document.meta.title,
        params.pageTitle ?? null, params.sourceUri, language, authorsJson, params.document.meta.published_at ?? null,
        parserInfo.version, parserInfo.method, parserInfo.profile, contentHash, outlinePathFor(docId), now, now
      );

      if (params.sourceType === "url" || params.sourceType === "singlefile_html") {
        const normalizedUrl = normalizeUrlForKnowledge(params.sourceUri);
        this.upsertAlias(params.itemId, "normalized_url", normalizedUrl, true);
      }

      chunksToIndex = this.replaceChunks(params.document, { rawdoc_id: captureId, source_type: params.sourceType } as RawDoc, params.itemId, captureId, parserInfo, now);

      this.storePackageFingerprint(
        params.itemId,
        packageEntries,
        params.document.sections.length
      );

      // Cleanup replaced doc version
      if (replacedDocId) {
        this.replaceActiveDocument(replacedDocId, docId);
      }

      if (params.epubMetadata) {
        this.upsertEpubMetadata(params.itemId, params.epubMetadata);
      }

      this.database!.exec("COMMIT");
    } catch (error) {
      this.database!.exec("ROLLBACK");
      throw error;
    }

    await this.finishDocumentReplacement(params.itemId, docId, chunksToIndex, replacedDocId);
    await this.embedAndStore(this.embeddingInputs(chunksToIndex));

    // Derive rawContentPath from existing file — raw content is never rewritten on reparse.
    const rawContentExt = contentExtension(params.sourceType);
    const rawContentPath = `rawdocs/${captureId}.${rawContentExt}`;

    const item = this.buildKnowledgeItem(
      this.database!.prepare("SELECT * FROM items WHERE item_id = ?").get(params.itemId) as unknown as ItemRow
    );
    return {
      knowledgeItem: item!,
      rawdoc: params.rawdoc,
      document: params.document,
      markdown: params.markdown,
      saved: true,
      paths: { rawContentPath, rawdocPath: paths.rawdocPath, documentPath: paths.documentPath, markdownPath: paths.markdownPath }
    };
  }

  // ── reparse helpers ────────────────────────────────────────────────────

  async loadCaptureByUrl(inputUrl: string): Promise<{ item: KnowledgeItem; html: string; rawdoc: RawDoc; itemId: string }> {
    await this.ensure();
    const row = this.findItemByUrlLikeAlias(inputUrl);
    if (!row || !row.active_capture_id) {
      throw new Error("Capture does not exist for this URL");
    }
    const html = await this.readText(`rawdocs/${row.active_capture_id}.html`);
    const rawdoc = JSON.parse(await this.readText(`rawdocs/${row.active_capture_id}.json`)) as RawDoc;
    return { item: this.buildKnowledgeItem(row), html, rawdoc, itemId: row.item_id };
  }

  async loadRawContentForItem(itemId: string): Promise<{ item: KnowledgeItem; html: string; rawdoc: RawDoc; content: string; contentExt: string; toc?: unknown }> {
    await this.ensure();
    const row = this.database!.prepare("SELECT * FROM items WHERE item_id = ?").get(itemId) as unknown as ItemRow | undefined;
    if (!row || !row.active_capture_id) {
      throw new Error("Item has no active capture");
    }
    const captureId = row.active_capture_id;
    const rawdoc = JSON.parse(await this.readText(`rawdocs/${captureId}.json`)) as RawDoc;

    let toc: unknown;
    try {
      const tocRaw = await this.readText(`rawdocs/${captureId}.toc.json`);
      toc = JSON.parse(tocRaw);
    } catch {
      // toc.json does not exist, skip
    }

    // EPUB/PDF: read raw binary from .epub/.pdf, return as Buffer for reparse
    if (rawdoc.source_type === "epub" || rawdoc.source_type === "pdf") {
      const ext = rawdoc.source_type;
      const bin = await readFile(resolveInsideRoot(this.root, `rawdocs/${captureId}.${ext}`));
      return {
        item: this.buildKnowledgeItem(row) as KnowledgeItem,
        html: "",
        rawdoc,
        content: bin.toString("base64"),
        contentExt: ext,
        toc
      };
    }

    if (rawdoc.source_type === "markdown") {
      const markdown = await this.readText(`rawdocs/${captureId}.md`);
      return { item: this.buildKnowledgeItem(row) as KnowledgeItem, html: "", rawdoc, content: markdown, contentExt: "md", toc };
    }

    const html = await this.readText(`rawdocs/${captureId}.html`);
    return { item: this.buildKnowledgeItem(row) as KnowledgeItem, html, rawdoc, content: html, contentExt: "html", toc };
  }

  async updateRawdocMetadata(itemId: string, metadata: Record<string, unknown>): Promise<void> {
    await this.ensure();
    const row = this.database!.prepare("SELECT active_capture_id FROM items WHERE item_id = ?").get(itemId) as { active_capture_id: string | null } | undefined;
    if (!row?.active_capture_id) throw new Error("Item has no active capture");
    const rawdocPath = `rawdocs/${row.active_capture_id}.json`;
    const rawdoc = await this.readJson<RawDoc>(rawdocPath);
    await this.writeJson(rawdocPath, { ...rawdoc, metadata });
  }

  // ── collection membership ──────────────────────────────────────────────

  private upsertCollectionMembershipWithinTransaction(
    params: {
      collectionId: string;
      orderIndex?: number;
      depth?: number;
      source?: string;
    },
    memberItemId: string,
    now: string
  ): void {
    const collection = this.database!.prepare(
      "SELECT item_type FROM items WHERE item_id = ?"
    ).get(params.collectionId) as { item_type: string } | undefined;
    if (collection?.item_type !== "collection") {
      throw new Error(`Collection not found: ${params.collectionId}`);
    }

    const prior = this.database!.prepare(`
      SELECT order_index, depth FROM collection_memberships
      WHERE collection_item_id = ? AND member_item_id = ?
    `).get(params.collectionId, memberItemId) as { order_index: number; depth: number } | undefined;
    if (!prior && params.orderIndex !== undefined) {
      this.database!.prepare(`
        UPDATE collection_memberships
        SET order_index = order_index + 1, updated_at = ?
        WHERE collection_item_id = ? AND order_index >= ?
      `).run(now, params.collectionId, params.orderIndex);
    }
    const nextOrder = this.database!.prepare(`
      SELECT COALESCE(MAX(order_index), -1) + 1 AS value
      FROM collection_memberships WHERE collection_item_id = ?
    `).get(params.collectionId) as { value: number };
    const orderIndex = params.orderIndex ?? prior?.order_index ?? nextOrder.value;
    const depth = params.depth ?? prior?.depth ?? 0;

    this.database!.prepare(`
      INSERT INTO collection_memberships (
        membership_id, collection_item_id, member_item_id, order_index, depth,
        inclusion_mode, inclusion_reason, source_rule_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'manual', ?, NULL, ?, ?)
      ON CONFLICT(collection_item_id, member_item_id) DO UPDATE SET
        order_index = excluded.order_index,
        depth = excluded.depth,
        inclusion_reason = COALESCE(excluded.inclusion_reason, collection_memberships.inclusion_reason),
        updated_at = excluded.updated_at
    `).run(makeId(), params.collectionId, memberItemId, orderIndex, depth, params.source ?? null, now, now);
    this.database!.prepare(
      "UPDATE items SET state = 'active', updated_at = ? WHERE item_id = ? AND item_type = 'collection'"
    ).run(now, params.collectionId);
  }

  async addExistingCollectionMember(params: {
    collectionId: string;
    normalizedUrl: string;
    orderIndex?: number;
    depth?: number;
    source?: string;
  }): Promise<void> {
    await this.ensure();
    const normalizedUrl = normalizeUrlForKnowledge(params.normalizedUrl);
    const memberItemId = `url:sha256:${urlHash(normalizedUrl)}`;
    const item = this.database!.prepare(
      "SELECT active_doc_id FROM items WHERE item_id = ? AND item_type = 'document'"
    ).get(memberItemId) as { active_doc_id: string | null } | undefined;
    if (!item?.active_doc_id) {
      throw new Error(`A parsed document is required before adding a collection member: ${normalizedUrl}`);
    }

    this.database!.exec("BEGIN IMMEDIATE");
    try {
      this.upsertAlias(memberItemId, "normalized_url", normalizedUrl, true);
      this.upsertCollectionMembershipWithinTransaction(params, memberItemId, new Date().toISOString());
      this.database!.exec("COMMIT");
    } catch (error) {
      this.database!.exec("ROLLBACK");
      throw error;
    }
  }

  async replaceCollectionMembers(collectionItemId: string, members: Array<{
    memberItemId: string;
    orderIndex: number;
    depth: number;
    inclusionMode?: string;
    inclusionReason?: string;
  }>): Promise<CollectionItem[]> {
    await this.ensure();
    const now = new Date().toISOString();
    this.database!.exec("BEGIN");
    try {
      this.database!.prepare("DELETE FROM collection_memberships WHERE collection_item_id = ?").run(collectionItemId);
      const insert = this.database!.prepare(`
        INSERT INTO collection_memberships (membership_id, collection_item_id, member_item_id, order_index, depth, inclusion_mode, inclusion_reason, source_rule_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
      `);
      for (const m of members) {
        insert.run(
          makeId(), collectionItemId, m.memberItemId, m.orderIndex, m.depth,
          m.inclusionMode ?? "manual", m.inclusionReason ?? null, now, now
        );
      }
      if (members.length > 0) {
        this.database!.prepare(
          "UPDATE items SET state = 'active', updated_at = ? WHERE item_id = ?"
        ).run(now, collectionItemId);
      }
      this.database!.exec("COMMIT");
    } catch (error) {
      this.database!.exec("ROLLBACK");
      throw error;
    }
    return this.loadCollectionMembers(collectionItemId);
  }

  async updateCollectionMemberItem(params: {
    collectionItemId: string;
    oldMemberItemId: string;
    newMemberItemId: string;
  }): Promise<void> {
    await this.ensure();
    const now = new Date().toISOString();
    this.database!.prepare(`
      UPDATE collection_memberships
      SET member_item_id = ?, updated_at = ?
      WHERE collection_item_id = ? AND member_item_id = ?
    `).run(params.newMemberItemId, now, params.collectionItemId, params.oldMemberItemId);
  }

  async loadCollection(
    collectionItemId: string
  ): Promise<{ collection: CollectionSummary; items: CollectionItemDetail[] }> {
    await this.ensure();
    const collection = this.loadCollectionSummary(collectionItemId);
    const items = await this.loadCollectionMembers(collectionItemId);
    return { collection, items };
  }

  private async loadCollectionMembers(collectionItemId: string): Promise<CollectionItemDetail[]> {
    const rows = this.database!.prepare(`
      SELECT
        cm.membership_id,
        cm.collection_item_id AS collection_id,
        COALESCE(i.item_id, cm.member_item_id) AS item_id,
        COALESCE((
          SELECT alias_value
          FROM item_aliases ia
          WHERE ia.item_id = i.item_id AND ia.alias_type = 'normalized_url'
          LIMIT 1
        ), '') AS normalized_url,
        i.active_doc_id AS doc_id,
        i.active_capture_id AS rawdoc_id,
        i.title,
        NULL AS page_title,
        cm.order_index,
        cm.depth,
        cm.parent_membership_id,
        cm.inclusion_reason AS source,
        'saved' AS state,
        i.creators_json,
        i.language,
        i.source_type,
        i.state AS item_state,
        cm.created_at,
        i.updated_at
      FROM collection_memberships cm
      LEFT JOIN items i ON i.item_id = cm.member_item_id
      WHERE cm.collection_item_id = ?
      ORDER BY cm.order_index ASC, cm.created_at ASC
    `).all(collectionItemId) as unknown as (CollectionMembershipRow & {
      collection_id: string;
      item_id: string;
      normalized_url: string;
      doc_id: string | null;
      rawdoc_id: string | null;
      title: string | null;
      page_title: null;
      order_index: number;
      depth: number;
      parent_membership_id: string | null;
      source: string | null;
      state: string;
      creators_json: string | null;
      language: string | null;
      source_type: ItemRow["source_type"] | null;
      item_state: ItemRow["state"] | null;
      created_at: string;
      updated_at: string | null;
    })[];

    return rows.map((row) => {
      const titles = titleFields(null, row.title, row.normalized_url || "");
      return {
        collectionItemId: row.membership_id,
        collectionId: row.collection_id,
        itemId: row.item_id,
        normalizedUrl: row.normalized_url,
        docId: row.doc_id ?? undefined,
        rawdocId: row.rawdoc_id ?? undefined,
        ...titles,
        orderIndex: row.order_index,
        depth: row.depth,
        parentItemId: row.parent_membership_id ?? undefined,
        source: row.source ?? undefined,
        state: row.state as BatchItemState,
        creators: safeJsonArray(row.creators_json ?? "[]"),
        language: row.language ?? undefined,
        sourceType: row.source_type ? knowledgeItemSourceType(row.source_type) : undefined,
        itemState: row.item_state ? knowledgeItemState(row.item_state) : undefined,
        createdAt: row.created_at,
        updatedAt: row.updated_at ?? row.created_at
      };
    });
  }

  async getCollectionsForItem(itemId: string): Promise<string[]> {
    await this.ensure();
    const rows = this.database!.prepare(
      "SELECT collection_item_id FROM collection_memberships WHERE member_item_id = ?"
    ).all(itemId as string) as unknown as { collection_item_id: string }[];
    return rows.map((r) => r.collection_item_id);
  }

  async getCollectionNavigation(
    collectionItemId: string,
    itemId: string
  ): Promise<{
    previous: { docId?: string; itemId: string; title?: string; normalizedUrl?: string } | null;
    next: { docId?: string; itemId: string; title?: string; normalizedUrl?: string } | null;
  }> {
    await this.ensure();
    const memberships = this.database!.prepare(
      "SELECT member_item_id, order_index FROM collection_memberships WHERE collection_item_id = ? ORDER BY order_index ASC"
    ).all(collectionItemId) as { member_item_id: string; order_index: number }[];
    const idx = memberships.findIndex((m) => m.member_item_id === itemId);
    if (idx < 0) return { previous: null, next: null };

    const toNav = (m: { member_item_id: string; order_index: number }) => {
      const item = this.database!.prepare("SELECT item_id, title, active_doc_id FROM items WHERE item_id = ?").get(m.member_item_id) as unknown as Pick<ItemRow, "item_id" | "title" | "active_doc_id"> | undefined;
      const alias = this.database!.prepare(
        "SELECT alias_value FROM item_aliases WHERE item_id = ? AND alias_type = 'normalized_url' LIMIT 1"
      ).get(m.member_item_id) as { alias_value: string } | undefined;
      return item ? {
        itemId: item.item_id,
        title: item.title ?? undefined,
        normalizedUrl: alias?.alias_value,
        docId: item.active_doc_id ?? undefined
      } : { itemId: m.member_item_id };
    };

    return {
      previous: idx > 0 ? toNav(memberships[idx - 1]) : null,
      next: idx < memberships.length - 1 ? toNav(memberships[idx + 1]) : null
    };
  }

  async getUsedCollectionMemberDocIds(): Promise<{ docIds: string[] }> {
    await this.ensure();
    const rows = this.database!.prepare(
      "SELECT DISTINCT i.active_doc_id FROM collection_memberships cm JOIN items i ON i.item_id = cm.member_item_id WHERE i.active_doc_id IS NOT NULL"
    ).all() as { active_doc_id: string }[];
    return { docIds: rows.map((r) => r.active_doc_id) };
  }

  // ── collection item CRUD ───────────────────────────────────────────────

  async upsertCollection(params: {
    collectionId?: string;
    title: string;
    sourceType?: string;
    rootUrl?: string;
    normalizedRootUrl?: string;
  }): Promise<{ collectionId: string; collection: CollectionSummary }> {
    await this.ensure();
    const now = new Date().toISOString();
    const normalizedRootUrl = params.normalizedRootUrl
      ?? (params.rootUrl ? normalizeUrlForKnowledge(params.rootUrl) : undefined);
    const identityKey = normalizedRootUrl ? urlHash(normalizedRootUrl) : null;
    const category = this.options.databaseCategory ?? "default";
    this.assertRegisteredCategory(category);

    // Deduplicate by identity_key when creating a new collection — same source
    // page should map to the same collection, preventing duplicates from
    // double-clicks or repeated batch saves.
    if (!params.collectionId && identityKey) {
      const existing = this.database!.prepare(
        "SELECT item_id FROM items WHERE item_type = 'collection' AND identity_key = ? LIMIT 1"
      ).get(identityKey) as { item_id: string } | undefined;
      if (existing) {
        // Reuse existing collection, update title in case it changed.
        this.database!.prepare(
          "UPDATE items SET title = ?, updated_at = ? WHERE item_id = ?"
        ).run(params.title, now, existing.item_id);
        return { collectionId: existing.item_id, collection: this.loadCollectionSummary(existing.item_id) };
      }
    }

    const id = params.collectionId ?? (identityKey ? `col:${category}:sha256:${identityKey}` : makeId());
    this.database!.prepare(`
      INSERT INTO items (item_id, item_type, source_type, identity_key, title, creators_json, tags_json, category, state, member_visibility_mode, created_at, updated_at)
      VALUES (?, 'collection', ?, ?, ?, '[]', '[]', ?, 'active', 'show_members', ?, ?)
      ON CONFLICT(item_id) DO UPDATE SET
        title = excluded.title,
        identity_key = excluded.identity_key,
        updated_at = excluded.updated_at
    `).run(id, params.sourceType ?? "virtual_collection", identityKey, params.title, category, now, now);
    if (params.rootUrl) {
      this.upsertAlias(id, "root_url", params.rootUrl, true);
    }
    if (normalizedRootUrl) {
      this.upsertAlias(id, "normalized_root_url", normalizedRootUrl, true);
    }
    return { collectionId: id, collection: this.loadCollectionSummary(id) };
  }

  private loadCollectionSummary(collectionItemId: string): CollectionSummary {
    const row = this.database!.prepare(
      "SELECT item_id, title, identity_key, source_type, state, created_at, updated_at FROM items WHERE item_id = ? AND item_type = 'collection'"
    ).get(collectionItemId) as unknown as ItemRow | undefined;
    if (!row) throw new Error("Collection not found");
    const memberCount = (this.database!.prepare(
      "SELECT COUNT(*) AS count FROM collection_memberships WHERE collection_item_id = ?"
    ).get(collectionItemId) as unknown as { count: number }).count;
    const aliases = this.loadAliasInfo(collectionItemId);
    return {
      collectionId: row.item_id,
      title: row.title ?? "",
      rootUrl: aliases.rootUrl ?? aliases.normalizedRootUrl,
      normalizedRootUrl: aliases.normalizedRootUrl,
      sourceType: row.source_type,
      state: row.state as CollectionState,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      itemCount: memberCount
    };
  }

  async listCollections(limit = 50): Promise<{ collections: CollectionSummary[] }> {
    await this.ensure();
    const rows = this.database!.prepare(
      "SELECT item_id FROM items WHERE item_type = 'collection' ORDER BY updated_at DESC LIMIT ?"
    ).all(Math.min(Math.max(Math.trunc(limit) || 50, 1), 200)) as { item_id: string }[];
    const collections = rows.map((r) => this.loadCollectionSummary(r.item_id));
    return { collections };
  }

  async checkCollectionName(title: string): Promise<{ exists: boolean }> {
    await this.ensure();
    const row = this.database!.prepare(
      "SELECT item_id FROM items WHERE item_type = 'collection' AND title = ?"
    ).get(title.trim()) as { item_id: string } | undefined;
    return { exists: Boolean(row) };
  }

  async deleteCollection(collectionItemId: string): Promise<{ deleted: boolean; collectionId: string }> {
    await this.ensure();
    this.database!.exec("BEGIN");
    try {
      this.database!.prepare("DELETE FROM collection_memberships WHERE collection_item_id = ?").run(collectionItemId);
      this.database!.prepare("DELETE FROM item_aliases WHERE item_id = ?").run(collectionItemId);
      this.database!.prepare("DELETE FROM items WHERE item_id = ?").run(collectionItemId);
      this.database!.exec("COMMIT");
    } catch (error) {
      this.database!.exec("ROLLBACK");
      throw error;
    }
    return { deleted: true, collectionId: collectionItemId };
  }

  // ── server-facing convenience methods ─────────────────────────────────

  async status(inputUrl: string): Promise<KnowledgeItem | null> {
    await this.ensure();
    const row = this.findItemByUrlLikeAlias(inputUrl);
    if (!row) return null;
    return this.buildKnowledgeItem(row);
  }

  async list(limit = 50): Promise<KnowledgeItem[]> {
    await this.ensure();
    const result = await this.listItems(undefined, limit);
    return result.items;
  }

  async deleteByUrl(inputUrl: string, mode: KnowledgeItemDeleteMode): Promise<KnowledgeItemDeleteResponse> {
    await this.ensure();
    const row = this.findItemByUrlLikeAlias(inputUrl);
    if (!row) throw new Error("Item not found for this URL");
    return this.deleteItem(row.item_id, mode);
  }

  async replaceCollectionItems(collectionId: string, items: Array<{
    normalizedUrl: string;
    title?: string;
    pageTitle?: string;
    source?: string;
    orderIndex: number;
    depth: number;
    state?: string;
  }>): Promise<CollectionItem[]> {
    await this.ensure();
    const now = new Date().toISOString();
    const category = this.options.databaseCategory ?? "default";
    this.assertRegisteredCategory(category);
    for (const item of items) {
      const hash = urlHash(item.normalizedUrl);
      const memberItemId = `url:sha256:${hash}`;
      this.database!.prepare(`
        INSERT INTO items (item_id, item_type, source_type, identity_key, title, creators_json, tags_json, category, state, active_capture_id, active_doc_id, created_at, updated_at)
        VALUES (?, 'document', 'url', ?, ?, '[]', '[]', ?, 'captured', NULL, NULL, ?, ?)
        ON CONFLICT(item_id) DO NOTHING
      `).run(memberItemId, hash, item.title ?? item.pageTitle ?? null, category, now, now);
      this.upsertAlias(memberItemId, "normalized_url", item.normalizedUrl, true);
    }
    const members = items.map((item, index) => ({
      memberItemId: `url:sha256:${urlHash(item.normalizedUrl)}`,
      orderIndex: item.orderIndex ?? index,
      depth: item.depth ?? 0,
      inclusionMode: "manual"
    }));
    return this.replaceCollectionMembers(collectionId, members);
  }

  async getCollectionsByDocId(docId: string): Promise<{ collections: Array<{ collectionId: string; title: string }> }> {
    await this.ensure();
    const docRow = this.database!.prepare("SELECT item_id FROM documents WHERE doc_id = ?").get(docId) as { item_id: string } | undefined;
    if (!docRow) return { collections: [] };
    const rows = this.database!.prepare(
      "SELECT cm.collection_item_id, i.title FROM collection_memberships cm JOIN items i ON i.item_id = cm.collection_item_id WHERE cm.member_item_id = ?"
    ).all(docRow.item_id) as { collection_item_id: string; title: string | null }[];
    return { collections: rows.map((r) => ({ collectionId: r.collection_item_id, title: r.title ?? "" })) };
  }

  async getUsedCollectionDocIds(): Promise<{ docIds: string[] }> {
    return this.getUsedCollectionMemberDocIds();
  }

  // ── epub metadata ──────────────────────────────────────────────────────

  private upsertEpubMetadata(itemId: string, input: EpubMetadataInput): void {
    this.database!.prepare(`
      INSERT INTO epub_metadata (item_id, isbn, publisher, published_at, identifiers_json, cover_asset_id, chapter_count, metadata_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(item_id) DO UPDATE SET
        isbn = excluded.isbn,
        publisher = excluded.publisher,
        published_at = excluded.published_at,
        identifiers_json = excluded.identifiers_json,
        cover_asset_id = excluded.cover_asset_id,
        chapter_count = excluded.chapter_count,
        metadata_json = excluded.metadata_json
    `).run(
      itemId,
      input.isbn ?? null,
      input.publisher ?? null,
      input.publishedAt ?? null,
      JSON.stringify(input.identifiers ?? {}),
      input.coverAssetId ?? null,
      input.chapterCount ?? 0,
      JSON.stringify(input.metadata ?? {})
    );
  }

  // ── document loading ───────────────────────────────────────────────────

  async loadDocumentItemId(docId: string): Promise<string | undefined> {
    await this.ensure();
    const row = this.database!.prepare("SELECT item_id FROM documents WHERE doc_id = ?").get(docId);
    return row?.item_id as string | undefined;
  }

  async loadDocument(docId: string): Promise<KnowledgeDocument | undefined> {
    await this.ensure();
    return this.readJson<KnowledgeDocument>(`documents/${docId}.json`).catch(() => undefined);
  }

  private async loadOutlineFile(
    docId: string,
    fallbackPath?: string
  ): Promise<DocumentOutlineFile | undefined> {
    const row = this.database!.prepare(
      "SELECT outline_path FROM documents WHERE doc_id = ?"
    ).get(docId) as { outline_path: string | null } | undefined;
    if (!row && !fallbackPath) return undefined;

    const relativePath = row?.outline_path || fallbackPath || outlinePathFor(docId);
    let contents: string;
    try {
      contents = await this.readText(relativePath);
    } catch (error) {
      if (!isMissingFile(error)) throw error;
      const document = await this.loadDocument(docId);
      if (!document) return undefined;
      await this.writeJsonIfMissing(relativePath, initialOutlineFor(document));
      contents = await this.readText(relativePath);
    }
    if (row && !row.outline_path) {
      this.database!.prepare("UPDATE documents SET outline_path = ? WHERE doc_id = ?")
        .run(relativePath, docId);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(contents) as unknown;
    } catch {
      throw new InvalidOutlineError("Outline file contains invalid JSON.");
    }
    return validateOutlineFile(parsed, docId);
  }

  async loadOutline(docId: string): Promise<DocumentOutlineResponse | undefined> {
    await this.ensure();
    const document = await this.loadDocument(docId);
    if (!document) return undefined;
    const outline = await this.loadOutlineFile(docId);
    if (!outline) return undefined;
    const sectionIds = new Set(document.sections.map((section) => section.section_id).filter(Boolean));
    const diagnostics: DocumentOutlineResponse["diagnostics"] = [];
    const normalizedTitle = normalizeOutlineTitle(document.meta.title);
    const hasTopTitle = outline.entries.some(
      (entry) => entry.target === "top" && normalizeOutlineTitle(entry.title) === normalizedTitle,
    );
    const duplicateTitleTarget = hasTopTitle ? leadingTitleHeading(document)?.section_id : undefined;
    const entries = outline.entries
      .map((entry, entryIndex) => ({ entry, entryIndex }))
      .filter(({ entry }) => !(
        duplicateTitleTarget &&
        entry.target === duplicateTitleTarget &&
        normalizeOutlineTitle(entry.title) === normalizedTitle
      ))
      .map(({ entry, entryIndex }) => {
        const targetAvailable = entry.target === "top" || sectionIds.has(entry.target);
        if (!targetAvailable) {
          diagnostics.push({ entryIndex, code: "target_not_found", target: entry.target });
        }
        return { ...entry, targetAvailable };
      });

    return { formatVersion: 1, docId, entries, diagnostics };
  }

  async loadMarkdown(docId: string): Promise<string> {
    await this.ensure();
    return this.readText(`markdown/${docId}.md`);
  }

  async loadGitHubAssetReference(itemId: string, assetRef: string): Promise<{
    owner: string;
    repo: string;
    commitSha: string;
    path: string;
    blobSha?: string;
    mediaType: string;
    size?: number;
  }> {
    const detail = await this.loadItemDetail(itemId);
    const metadata = detail.rawdoc?.metadata;
    if (!metadata || metadata.provider !== "github") {
      throw new Error("GitHub asset is not available for this item");
    }
    const assets = Array.isArray(metadata.assets) ? metadata.assets : [];
    const asset = assets.find((value) => isObjectRecord(value) && value.assetRef === assetRef);
    if (!asset || !isObjectRecord(asset)) {
      throw new Error("GitHub asset does not exist");
    }
    const owner = stringValue(metadata.owner);
    const repo = stringValue(metadata.repo);
    const commitSha = stringValue(metadata.commitSha);
    const path = stringValue(asset.path);
    const blobSha = stringValue(asset.blobSha);
    const mediaType = stringValue(asset.mediaType) ?? "application/octet-stream";
    if (!owner || !repo || !commitSha || !path) {
      throw new Error("GitHub asset metadata is incomplete");
    }
    return {
      owner,
      repo,
      commitSha,
      path,
      ...(blobSha ? { blobSha } : {}),
      mediaType,
      size: numberValue(asset.size)
    };
  }

  async loadAsset(assetId: string): Promise<{ path: string; contentType: string; bytes: Buffer }> {
    const assetPath = resolveInsideRoot(this.root, `assets/${assetId}`);
    const bytes = await readFile(assetPath);
    const contentType = guessContentType(assetId);
    return { path: assetPath, contentType, bytes };
  }

  // ── offline package (reader contract) ──────────────────────────────────

  private async buildPackageCoreEntries(document: KnowledgeDocument, markdown: string): Promise<{
    entries: PackageEntry[];
    coreHash: string;
    coreContentBytes: number;
    assetCount: number;
    warnings: string[];
  }> {
    const entries: PackageEntry[] = [
      { path: "document.json", bytes: serializeDocumentFile(document) },
      { path: "markdown.md", bytes: serializeMarkdownFile(markdown) }
    ];
    const warnings: string[] = [];
    const seen = new Set<string>();
    const assetIdFromReference = (assetId?: string, path?: string): string | undefined => {
      if (assetId) return assetId;
      if (!path) return undefined;
      return /(?:^|\/)assets\/([^/]+)$/.exec(path)?.[1];
    };

    for (const section of document.sections) {
      for (const asset of section.assets ?? []) {
        const assetId = assetIdFromReference(asset.asset_id, asset.path);
        if (!assetId || seen.has(assetId)) continue;
        seen.add(assetId);
        const loaded = await this.loadAsset(assetId).catch(() => undefined);
        if (!loaded) {
          warnings.push(`missing_asset:${assetId}`);
          continue;
        }
        entries.push({ path: `assets/${assetId}`, bytes: loaded.bytes });
      }
    }

    return {
      entries,
      coreHash: packageContentHash(entries),
      coreContentBytes: packageContentBytes(entries),
      assetCount: entries.filter((entry) => entry.path.startsWith("assets/")).length,
      warnings
    };
  }

  async buildPackageEntries(
    document: KnowledgeDocument,
    markdown: string,
    fallbackOutlinePath?: string
  ): Promise<{
    entries: PackageEntry[];
    coreHash: string;
    coreContentBytes: number;
    contentHash: string;
    contentBytes: number;
    assetCount: number;
    warnings: string[];
  }> {
    const core = await this.buildPackageCoreEntries(document, markdown);
    const outline = await this.loadOutlineFile(document.doc_id, fallbackOutlinePath);
    if (!outline) throw new InvalidOutlineError("Outline file is not available for this document.");
    const outlineBytes = serializeOutlineFile(outline);
    const entries: PackageEntry[] = [
      ...core.entries,
      { path: "outline.json", bytes: outlineBytes }
    ];
    return {
      entries,
      coreHash: core.coreHash,
      coreContentBytes: core.coreContentBytes,
      contentHash: readerPackageContentHash(core.coreHash, outlineBytes),
      contentBytes: packageContentBytes(entries),
      assetCount: core.assetCount,
      warnings: core.warnings
    };
  }

  private storePackageFingerprint(itemId: string, built: {
    coreHash: string;
    coreContentBytes: number;
    assetCount: number;
  }, sectionCount: number): void {
    this.database!.prepare(
      "UPDATE items SET content_hash = ?, content_bytes = ?, section_count = ?, asset_count = ? WHERE item_id = ?"
    ).run(built.coreHash, built.coreContentBytes, sectionCount, built.assetCount, itemId);
  }

  async loadPackage(itemId: string): Promise<{
    item: KnowledgeItem;
    document: KnowledgeDocument;
    markdown: string;
    entries: PackageEntry[];
    contentHash: string;
    contentBytes: number;
    warnings: string[];
  } | undefined> {
    // Unknown items throw upstream; the package API treats them as "not available".
    const detail = await this.loadItemDetail(itemId).catch(() => undefined);
    if (!detail?.item || !detail.document) return undefined;
    const markdown = await this.loadMarkdown(detail.document.doc_id);
    const built = await this.buildPackageEntries(detail.document, markdown);
    return {
      item: detail.item,
      document: detail.document,
      markdown,
      entries: built.entries,
      contentHash: built.contentHash,
      contentBytes: built.contentBytes,
      warnings: built.warnings
    };
  }

  async localPackageHash(itemId: string): Promise<string | undefined> {
    await this.ensure();
    const row = this.database!.prepare(
      "SELECT content_hash, active_doc_id FROM items WHERE item_id = ? AND item_type = 'document'"
    ).get(itemId) as { content_hash: string | null; active_doc_id: string | null } | undefined;
    if (!row?.content_hash || !row.active_doc_id) return undefined;
    try {
      const outline = await this.loadOutlineFile(row.active_doc_id);
      if (!outline) return undefined;
      return readerPackageContentHash(row.content_hash, serializeOutlineFile(outline));
    } catch (error) {
      if (error instanceof InvalidOutlineError || isMissingFile(error)) return undefined;
      throw error;
    }
  }

  async importSyncItemMetadata(item: KnowledgeItem): Promise<void> {
    await this.ensure();
    this.assertRegisteredCategory(item.category);
    const identityKey = item.identityHash || null;
    this.database!.prepare(`
      INSERT INTO items (item_id, item_type, source_type, identity_key, title, subtitle, creators_json, language, tags_json, category, state, active_capture_id, active_doc_id, created_at, updated_at, parsed_at)
      VALUES (?, 'document', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(item_id) DO UPDATE SET
        source_type = excluded.source_type,
        identity_key = excluded.identity_key,
        title = excluded.title,
        subtitle = excluded.subtitle,
        creators_json = excluded.creators_json,
        language = excluded.language,
        tags_json = excluded.tags_json,
        category = excluded.category,
        state = excluded.state,
        active_capture_id = excluded.active_capture_id,
        active_doc_id = excluded.active_doc_id,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        parsed_at = excluded.parsed_at
    `).run(
      item.itemId,
      item.sourceType,
      identityKey,
      item.title ?? null,
      item.subtitle ?? null,
      JSON.stringify(item.creators ?? []),
      item.language ?? null,
      JSON.stringify(item.tags ?? []),
      item.category,
      item.state,
      item.activeRawdocId || null,
      item.activeDocId ?? null,
      item.createdAt,
      item.updatedAt,
      item.parsedAt ?? null
    );
    if (item.normalizedUrl) this.upsertAlias(item.itemId, "normalized_url", item.normalizedUrl, true);
    if (item.originalUrl) this.upsertAlias(item.itemId, "original_url", item.originalUrl, false);
    if (item.canonicalUrl) this.upsertAlias(item.itemId, "canonical_url", item.canonicalUrl, false);
  }

  async importSyncRawdoc(
    itemId: string,
    rawdoc: RawDoc,
    contentExt: string,
    contentType: string | null,
    bytes: Buffer
  ): Promise<void> {
    await this.ensure();
    const captureId = rawdoc.rawdoc_id;
    if (!captureId) throw new Error("rawdoc id is required");
    const ext = sanitizeExtension(contentExt || contentExtension(rawdoc.source_type));
    const now = new Date().toISOString();
    await Promise.all([
      this.writeBuffer(`rawdocs/${captureId}.${ext}`, bytes),
      this.writeJson(`rawdocs/${captureId}.json`, rawdoc)
    ]);
    this.database!.prepare(`
      INSERT INTO rawdocs (capture_id, item_id, source_uri, source_type, input_mode, content_type, content_length, content_hash, content_ext, page_title, captured_at, created_at)
      VALUES (?, ?, ?, ?, 'sync', ?, ?, ?, ?, NULL, ?, ?)
      ON CONFLICT(capture_id) DO UPDATE SET
        item_id = excluded.item_id,
        source_uri = excluded.source_uri,
        source_type = excluded.source_type,
        content_type = excluded.content_type,
        content_length = excluded.content_length,
        content_hash = excluded.content_hash,
        content_ext = excluded.content_ext,
        captured_at = excluded.captured_at
    `).run(
      captureId,
      itemId,
      rawdoc.source_uri,
      rawdoc.source_type,
      contentType ?? rawdoc.content_type ?? null,
      bytes.byteLength,
      sha256Buffer(bytes),
      ext,
      rawdoc.fetch_time,
      now
    );
    this.database!.prepare("UPDATE items SET active_capture_id = ? WHERE item_id = ?")
      .run(captureId, itemId);
  }

  async writeOutlineFile(docId: string, bytes: Buffer): Promise<void> {
    await this.ensure();
    let parsed: unknown;
    try {
      parsed = JSON.parse(bytes.toString("utf8")) as unknown;
    } catch {
      throw new InvalidOutlineError("Outline file contains invalid JSON.");
    }
    validateOutlineFile(parsed, docId);
    const relativePath = outlinePathFor(docId);
    await this.writeBuffer(relativePath, bytes);
    this.database!.prepare("UPDATE documents SET outline_path = ? WHERE doc_id = ?")
      .run(relativePath, docId);
  }

  async writeSyncAssets(entries: Array<{ path: string; bytes: Buffer }>): Promise<number> {
    await this.ensure();
    let written = 0;
    for (const entry of entries) {
      const normalized = entry.path.replace(/\\/g, "/");
      if (!normalized.startsWith("assets/") || normalized.length <= "assets/".length) continue;
      const assetPath = normalized.slice("assets/".length);
      if (!assetPath || assetPath.split("/").some((part) => !part || part === "." || part === "..")) {
        throw new Error(`Unsafe package asset path: ${entry.path}`);
      }
      await this.writeBuffer(`assets/${assetPath}`, entry.bytes);
      written += 1;
    }
    return written;
  }

  async loadRawdocBytes(itemId: string): Promise<{
    bytes: Buffer;
    contentExt: string;
    contentType: string | null;
    rawdoc?: RawDoc;
  } | undefined> {
    await this.ensure();
    const row = this.database!.prepare(`
      SELECT r.capture_id, r.content_ext, r.content_type, r.source_type
      FROM items i
      JOIN rawdocs r ON r.capture_id = i.active_capture_id
      WHERE i.item_id = ?
    `).get(itemId) as {
      capture_id: string;
      content_ext: string;
      content_type: string | null;
      source_type: string;
    } | undefined;
    if (!row) return undefined;
    const contentExt = sanitizeExtension(row.content_ext || contentExtension(row.source_type));
    try {
      const bytes = await readFile(resolveInsideRoot(this.root, `rawdocs/${row.capture_id}.${contentExt}`));
      const rawdoc = await this.readJson<RawDoc>(`rawdocs/${row.capture_id}.json`).catch(() => undefined);
      return { bytes, contentExt, contentType: row.content_type, rawdoc };
    } catch (error) {
      if (isMissingFile(error)) return undefined;
      throw error;
    }
  }

  async mergeReadingProgress(itemId: string, remote: ReadingProgressSnapshot): Promise<boolean> {
    await this.ensure();
    const row = this.database!.prepare(
      "SELECT reading_progress_json FROM items WHERE item_id = ?"
    ).get(itemId) as { reading_progress_json: string | null } | undefined;
    if (!row) return false;
    const local = readingProgressFromJson(row.reading_progress_json);
    const localTime = local?.updatedAt ? Date.parse(local.updatedAt) : Number.NEGATIVE_INFINITY;
    const remoteTime = remote.updatedAt ? Date.parse(remote.updatedAt) : Number.NEGATIVE_INFINITY;
    const newer = remoteTime > localTime ||
      (remoteTime === localTime && remote.revision > (local?.revision ?? -1));
    if (!newer) return false;
    this.database!.prepare(
      "UPDATE items SET reading_progress_json = ? WHERE item_id = ?"
    ).run(JSON.stringify(remote), itemId);
    return true;
  }

  async importCollectionMembers(
    collectionId: string,
    members: SyncedCollectionMember[]
  ): Promise<{ written: number; skipped: number }> {
    await this.ensure();
    const now = new Date().toISOString();
    let written = 0;
    let skipped = 0;
    this.database!.exec("BEGIN IMMEDIATE");
    try {
      this.database!.prepare("DELETE FROM collection_memberships WHERE collection_item_id = ?")
        .run(collectionId);
      const itemExists = this.database!.prepare("SELECT 1 AS present FROM items WHERE item_id = ?");
      const insert = this.database!.prepare(`
        INSERT INTO collection_memberships (membership_id, collection_item_id, member_item_id, order_index, depth, parent_membership_id, inclusion_mode, inclusion_reason, source_rule_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const membershipIds = new Map<string, string>();
      for (const member of members) {
        if (!itemExists.get(member.memberItemId)) {
          skipped += 1;
          continue;
        }
        const membershipId = member.membershipId || makeId();
        membershipIds.set(member.membershipId, membershipId);
        const parentMembershipId = member.parentMembershipId
          ? membershipIds.get(member.parentMembershipId) ?? member.parentMembershipId
          : null;
        insert.run(
          membershipId,
          collectionId,
          member.memberItemId,
          member.orderIndex,
          member.depth,
          parentMembershipId,
          member.inclusionMode || "manual",
          member.inclusionReason,
          member.sourceRuleId,
          now,
          now
        );
        written += 1;
      }
      this.database!.exec("COMMIT");
    } catch (error) {
      this.database!.exec("ROLLBACK");
      throw error;
    }
    return { written, skipped };
  }

  async exportCollections(): Promise<Array<{
    collection: CollectionSummary;
    members: SyncedCollectionMember[];
  }>> {
    await this.ensure();
    const rows = this.database!.prepare(
      "SELECT item_id FROM items WHERE item_type = 'collection' ORDER BY updated_at DESC, item_id ASC"
    ).all() as Array<{ item_id: string }>;
    return rows.map((row) => {
      const members = this.database!.prepare(`
        SELECT membership_id, member_item_id, order_index, depth, parent_membership_id,
               inclusion_mode, inclusion_reason, source_rule_id
        FROM collection_memberships
        WHERE collection_item_id = ?
        ORDER BY order_index ASC, created_at ASC
      `).all(row.item_id) as Array<{
        membership_id: string;
        member_item_id: string;
        order_index: number;
        depth: number;
        parent_membership_id: string | null;
        inclusion_mode: string;
        inclusion_reason: string | null;
        source_rule_id: string | null;
      }>;
      return {
        collection: this.loadCollectionSummary(row.item_id),
        members: members.map((member) => ({
          membershipId: member.membership_id,
          memberItemId: member.member_item_id,
          orderIndex: member.order_index,
          depth: member.depth,
          parentMembershipId: member.parent_membership_id,
          inclusionMode: member.inclusion_mode,
          inclusionReason: member.inclusion_reason,
          sourceRuleId: member.source_rule_id
        }))
      };
    });
  }

  async listCatalogItems(): Promise<KnowledgeCatalogItem[]> {
    await this.ensure();
    const rows = this.database!.prepare(`
      SELECT i.item_id, i.active_doc_id, i.title, i.source_type, i.state, i.updated_at, i.parsed_at,
             i.content_hash, i.content_bytes, i.section_count, i.asset_count,
             a.alias_value AS source_url
      FROM items i
      LEFT JOIN item_aliases a
        ON a.item_id = i.item_id AND a.alias_type = 'normalized_url'
      WHERE i.item_type = 'document'
      ORDER BY COALESCE(i.parsed_at, i.updated_at) DESC, i.item_id ASC
    `).all() as Array<{
      item_id: string;
      active_doc_id: string | null;
      title: string | null;
      source_type: string;
      state: string;
      updated_at: string;
      parsed_at: string | null;
      content_hash: string | null;
      content_bytes: number | null;
      section_count: number | null;
      asset_count: number | null;
      source_url: string | null;
    }>;

    const items: KnowledgeCatalogItem[] = [];
    for (const row of rows) {
      let coreHash = row.content_hash;
      let coreContentBytes = row.content_bytes;
      let sectionCount = row.section_count;
      let assetCount = row.asset_count;
      const documentId = row.active_doc_id;

      if (!coreHash || coreContentBytes === null || sectionCount === null || assetCount === null) {
        const document = documentId ? await this.loadDocument(documentId).catch(() => undefined) : undefined;
        if (!document || !documentId) {
          items.push({
            itemId: row.item_id,
            docId: documentId,
            title: row.title ?? row.item_id,
            sourceType: row.source_type,
            state: row.state,
            updatedAt: row.updated_at,
            parsedAt: row.parsed_at,
            contentHash: null,
            contentBytes: null,
            sectionCount,
            assetCount,
            sourceUrl: row.source_url
          });
          continue;
        }

        const markdown = await this.loadMarkdown(documentId).catch(() => "");
        const built = await this.buildPackageCoreEntries(document, markdown);
        coreHash = built.coreHash;
        coreContentBytes = built.coreContentBytes;
        sectionCount = document.sections.length;
        assetCount = built.assetCount;
        this.storePackageFingerprint(row.item_id, built, document.sections.length);
      }

      let outlineBytes: Buffer;
      try {
        const outline = documentId ? await this.loadOutlineFile(documentId) : undefined;
        if (!outline) throw new InvalidOutlineError("Outline file is not available for this document.");
        outlineBytes = serializeOutlineFile(outline);
      } catch (error) {
        if (!(error instanceof InvalidOutlineError)) throw error;
        items.push({
          itemId: row.item_id,
          docId: documentId,
          title: row.title ?? row.item_id,
          sourceType: row.source_type,
          state: row.state,
          updatedAt: row.updated_at,
          parsedAt: row.parsed_at,
          contentHash: null,
          contentBytes: null,
          sectionCount,
          assetCount,
          sourceUrl: row.source_url
        });
        continue;
      }

      items.push({
        itemId: row.item_id,
        docId: documentId,
        title: row.title ?? row.item_id,
        sourceType: row.source_type,
        state: row.state,
        updatedAt: row.updated_at,
        parsedAt: row.parsed_at,
        contentHash: readerPackageContentHash(coreHash, outlineBytes),
        contentBytes: coreContentBytes + outlineBytes.byteLength,
        sectionCount,
        assetCount,
        sourceUrl: row.source_url
      });
    }
    return items;
  }

  async prepareDocumentAssets(document: KnowledgeDocument): Promise<KnowledgeDocument> {
    await this.ensure();
    const next: KnowledgeDocument = JSON.parse(JSON.stringify(document)) as KnowledgeDocument;
    let firstAssetId: string | undefined;
    for (const section of next.sections) {
      for (const asset of section.assets ?? []) {
        if (!asset.path || !isAbsolute(asset.path)) continue;
        const bytes = await readFile(asset.path).catch(() => undefined);
        if (!bytes) continue;
        const extension = sanitizeExtension(extname(asset.path)) || "bin";
        const assetId = `${sha256Buffer(bytes).slice(0, 16)}.${extension}`;
        const target = resolveInsideRoot(this.root, `assets/${assetId}`);
        await mkdir(dirname(target), { recursive: true });
        await copyFile(asset.path, target).catch(async (error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        });
        asset.asset_id = assetId;
        asset.path = `assets/${assetId}`;
        firstAssetId ??= assetId;
      }
    }
    next.meta.cover_asset_id ??= firstAssetId;
    next.meta.statistics = computeDocumentStatistics(next);
    return next;
  }

  // ── batch queue (transitional, pending refresh_* storage) ─────────────

  async recoverStaleJobs(): Promise<number> {
    await this.ensure();
    const result = this.database!.prepare(
      "UPDATE batch_jobs SET state = 'failed' WHERE state = 'running'"
    ).run();
    this.database!.prepare(
      "UPDATE batch_items SET state = 'failed', error_code = 'stale', error_message = 'Job was interrupted', updated_at = ? WHERE state IN ('fetching', 'parsing', 'saving')"
    ).run(new Date().toISOString());
    return Number(result.changes);
  }

  async resetFailedBatchItems(jobId: string): Promise<number> {
    await this.ensure();
    const result = this.database!.prepare(
      "UPDATE batch_items SET state = 'pending', error_code = NULL, error_message = NULL, updated_at = ? WHERE job_id = ? AND state = 'failed'"
    ).run(new Date().toISOString(), jobId);
    return Number(result.changes);
  }

  async createBatchJob(params: {
    sourcePageUrl: string;
    collectionId?: string;
    mode: string;
    totalCount: number;
    items?: Array<{
      url: string;
      normalizedUrl: string;
      source?: string;
      titleHint?: string;
    }>;
    options?: Record<string, unknown>;
  }): Promise<{ jobId: string }> {
    await this.ensure();
    const jobId = makeId();
    const now = new Date().toISOString();
    this.database!.prepare(`
      INSERT INTO batch_jobs (job_id, collection_id, source_page_url, mode, state, total_count, options_json, created_at)
      VALUES (?, ?, ?, ?, 'queued', ?, ?, ?)
    `).run(jobId, params.collectionId ?? null, params.sourcePageUrl, params.mode, params.totalCount, params.options ? JSON.stringify(params.options) : null, now);
    if (params.items?.length) {
      const insertItem = this.database!.prepare(`
        INSERT INTO batch_items (item_id, job_id, collection_id, url, normalized_url, source, title_hint, state, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
      `);
      for (const item of params.items) {
        insertItem.run(makeId(), jobId, params.collectionId ?? null, item.url, item.normalizedUrl, item.source ?? null, item.titleHint ?? null, now, now);
      }
    }
    return { jobId };
  }

  async listPendingBatchItems(jobId: string): Promise<BatchJobItem[]> {
    await this.ensure();
    const rows = this.database!.prepare(
      "SELECT * FROM batch_items WHERE job_id = ? AND state = 'pending' ORDER BY created_at ASC"
    ).all(jobId) as unknown as BatchItemRow[];
    return rows.map(toBatchJobItem);
  }

  async loadBatchJob(jobId: string): Promise<BatchJobResponse> {
    await this.ensure();
    const job = this.database!.prepare("SELECT * FROM batch_jobs WHERE job_id = ?").get(jobId) as BatchJobRow | undefined;
    if (!job) throw new Error("Batch job not found");
    const items = this.database!.prepare(
      "SELECT * FROM batch_items WHERE job_id = ? ORDER BY created_at ASC"
    ).all(jobId) as unknown as BatchItemRow[];
    return {
      collectionId: job.collection_id ?? undefined,
      jobId: job.job_id,
      state: job.state,
      total: job.total_count,
      saved: job.saved_count,
      skipped: job.skipped_count,
      failed: job.failed_count,
      cancelled: job.cancelled_count,
      items: items.map(toBatchJobItem)
    };
  }

  async updateBatchJobState(jobId: string, state: BatchJobState): Promise<void> {
    await this.ensure();
    const updates: Record<string, string | null> = { state };
    if (state === "running") updates.started_at = new Date().toISOString();
    if (state === "succeeded" || state === "failed" || state === "cancelled") updates.finished_at = new Date().toISOString();
    const setClauses = Object.entries(updates).map(([k]) => `${k} = ?`).join(", ");
    this.database!.prepare(`UPDATE batch_jobs SET ${setClauses} WHERE job_id = ?`).run(...Object.values(updates), jobId);
  }

  async updateBatchItem(params: {
    itemId: string;
    state?: BatchItemState;
    normalizedUrl?: string;
    rawdocId?: string;
    docId?: string;
    errorCode?: string;
    errorMessage?: string;
    incrementAttempt?: boolean;
  }): Promise<void> {
    await this.ensure();
    const sets: string[] = ["updated_at = ?"];
    const values: unknown[] = [new Date().toISOString()];
    if (params.state) { sets.push("state = ?"); values.push(params.state); }
    if (params.normalizedUrl) { sets.push("normalized_url = ?"); values.push(params.normalizedUrl); }
    if (params.rawdocId) { sets.push("rawdoc_id = ?"); values.push(params.rawdocId); }
    if (params.docId) { sets.push("doc_id = ?"); values.push(params.docId); }
    if (params.errorCode) { sets.push("error_code = ?"); values.push(params.errorCode); }
    if (params.errorMessage) { sets.push("error_message = ?"); values.push(params.errorMessage); }
    if (params.incrementAttempt) sets.push("attempt_count = attempt_count + 1");
    values.push(params.itemId);
    this.database!.prepare(`UPDATE batch_items SET ${sets.join(", ")} WHERE item_id = ?`).run(...values as string[]);
    // Update job counters
    if (params.state === "saved") {
      this.database!.prepare("UPDATE batch_jobs SET saved_count = saved_count + 1 WHERE job_id = (SELECT job_id FROM batch_items WHERE item_id = ?)").run(params.itemId);
    } else if (params.state === "skipped") {
      this.database!.prepare("UPDATE batch_jobs SET skipped_count = skipped_count + 1 WHERE job_id = (SELECT job_id FROM batch_items WHERE item_id = ?)").run(params.itemId);
    } else if (params.state === "failed") {
      this.database!.prepare("UPDATE batch_jobs SET failed_count = failed_count + 1 WHERE job_id = (SELECT job_id FROM batch_items WHERE item_id = ?)").run(params.itemId);
    } else if (params.state === "cancelled") {
      this.database!.prepare("UPDATE batch_jobs SET cancelled_count = cancelled_count + 1 WHERE job_id = (SELECT job_id FROM batch_items WHERE item_id = ?)").run(params.itemId);
    }
  }

  // ── search / context ───────────────────────────────────────────────────

  async search(query: string, options: SearchOptions = {}): Promise<SearchResultItem[]> {
    await this.ensure();
    const trimmed = query.trim();
    if (!trimmed) return [];
    if (!this.searchEnabled) return [];
    const searchResults = await this.searchChunks(trimmed, options);
    const results = await Promise.all(searchResults.map(async (c) => {
      const normalizedUrl = this.resolveSearchNormalizedUrl(c);
      return {
        chunkId: c.chunk_id,
        itemId: c.item_id,
        docId: c.doc_id,
        rawdocId: c.capture_id,
        sectionIds: safeJsonArray(c.section_ids_json ?? "[]"),
        title: c.title,
        pageTitle: c.page_title ?? undefined,
        contentTitle: c.title,
        displayTitle: c.page_title ?? c.title,
        sourceUrl: c.source_url ?? undefined,
        normalizedUrl,
        headingPath: c.heading_path ?? undefined,
        snippet: c.text.slice(0, 300),
        score: c.score ?? 0,
        parserVersion: c.parser_version ?? undefined,
        parserMethod: c.parser_method ?? undefined,
        parserProfile: c.parser_profile ?? undefined,
        ...(options.trace ? { trace: this.buildTrace(query, c) } : {})
      };
    }));
    return results;
  }

  async retrieveContext(query: string, options: ContextOptions = {}): Promise<ContextPackResponse> {
    await this.ensure();
    const trimmed = query.trim();
    const maxChars = options.maxChars ?? 6000;
    if (!this.searchEnabled) {
      return {
        query: trimmed,
        retriever: "disabled",
        packer: "section_chunk_v1",
        budget: { maxChars, usedChars: 0 },
        contextText: "",
        citations: []
      };
    }
    if (!trimmed) {
      return {
        query: "",
        retriever: this.retriever,
        packer: "section_chunk_v1",
        budget: { maxChars, usedChars: 0 },
        contextText: "",
        citations: []
      };
    }
    const searchResults = await this.searchChunks(trimmed, { ...options, limit: options.limit ?? 10 });
    let usedChars = 0;
    const citations: ContextCitation[] = [];
    for (const c of searchResults) {
      const normalizedUrl = this.resolveSearchNormalizedUrl(c);
      const baseContent = c.text.length > 800 ? c.text.slice(0, 800) + CONTEXT_TRUNCATION_SUFFIX : c.text;
      const marker: string = `[${citations.length + 1}]`;
      const displayTitle = c.page_title ?? c.title;
      const sourceLabel = c.source_url ?? "unknown";
      const prefix = `${marker} ${displayTitle}\nSource: ${sourceLabel}\n`;
      const remainingChars = maxChars - usedChars - prefix.length;
      if (remainingChars <= 0 && citations.length > 0) break;
      const content = baseContent.length > remainingChars && remainingChars > CONTEXT_TRUNCATION_SUFFIX.length
        ? `${baseContent.slice(0, remainingChars - CONTEXT_TRUNCATION_SUFFIX.length)}${CONTEXT_TRUNCATION_SUFFIX}`
        : baseContent;
      const citation: ContextCitation = {
        citationId: c.chunk_id,
        marker,
        rank: citations.length + 1,
        chunkId: c.chunk_id,
        docId: c.doc_id,
        rawdocId: c.capture_id,
        sectionIds: safeJsonArray(c.section_ids_json ?? "[]"),
        title: c.title,
        pageTitle: c.page_title ?? undefined,
        contentTitle: c.title,
        displayTitle,
        sourceUrl: c.source_url ?? undefined,
        normalizedUrl,
        headingPath: c.heading_path ?? undefined,
        content,
        score: c.score ?? 0,
        parserVersion: c.parser_version ?? undefined,
        parserMethod: c.parser_method ?? undefined,
        parserProfile: c.parser_profile ?? undefined,
        truncated: c.text.length > 800,
        ...(options.trace ? { trace: this.buildTrace(query, c) } : {})
      };
      if ((usedChars + prefix.length + content.length) > maxChars && citations.length > 0) break;
      citations.push(citation);
      usedChars += prefix.length + content.length;
    }
    const contextText = citations.map((citation) => (
      `${citation.marker} ${citation.displayTitle || citation.title}\n`
      + `Source: ${citation.normalizedUrl || citation.sourceUrl || "unknown"}\n`
      + `${citation.content}`
    )).join("\n\n");
    return {
      query: trimmed,
      retriever: this.retriever,
      packer: "section_chunk_v1",
      budget: {
        maxChars,
        usedChars: contextText.length
      },
      contextText,
      citations
    };
  }

  private async searchChunks(query: string, options: SearchOptions): Promise<SearchChunkRow[]> {
    const limit = Math.min(options.limit || 20, 50);
    if (!this.hybridEnabled) {
      return this.searchChunksFts(query, options, limit);
    }
    const poolSize = Math.min(Math.max(limit * 4, 40), 200);
    const ftsRows = this.searchChunksFts(query, options, poolSize);
    let vectorRows: SearchChunkRow[] = [];
    try {
      vectorRows = await this.searchChunksVector(query, options, poolSize);
    } catch (error) {
      console.warn(`[knowledge-store] hybrid vector search failed, using FTS only: ${error instanceof Error ? error.message : String(error)}`);
    }
    return fuseRankedChunks(ftsRows, vectorRows, limit);
  }

  private searchChunksFts(query: string, options: SearchOptions, limit: number): SearchChunkRow[] {
    const terms = splitSearchTerms(query);
    if (terms.length === 0) return [];
    if (options.category && this.options.databaseCategory && options.category !== this.options.databaseCategory) return [];
    const categoryFilter = options.category ? " AND c.category = ?" : "";
    const useLike = terms.some((term) => Array.from(term).length < 3);
    const merged = new Map<string, { row: SearchChunkRow; score: number }>();
    for (const shard of this.searchIndex!.shards()) {
      let rows: SearchChunkRow[];
    if (useLike) {
      let sql = "SELECT c.*, 0 AS rank FROM chunks c WHERE 1 = 1";
      const allParams: unknown[] = [];
      for (const term of terms) {
        const pattern = `%${term.replace(/[\\%_]/g, (match) => `\\${match}`)}%`;
        sql += " AND (c.text LIKE ? ESCAPE '\\' OR c.title LIKE ? ESCAPE '\\' OR COALESCE(c.heading_path, '') LIKE ? ESCAPE '\\')";
        allParams.push(pattern, pattern, pattern);
      }
      if (options.docId) {
        sql += " AND c.doc_id = ?";
        allParams.push(options.docId);
      }
      sql += categoryFilter;
      if (options.category) allParams.push(options.category);
      sql += " ORDER BY c.rowid DESC LIMIT ?";
      allParams.push(limit);
        rows = shard.database.prepare(sql).all(...allParams as string[]) as unknown as SearchChunkRow[];
      } else {
        const { ftsQuery } = buildFtsQuery(query);
        let sql = "SELECT c.*, rank FROM chunks c JOIN chunks_fts fts ON c.rowid = fts.rowid WHERE chunks_fts MATCH ?";
        const allParams: unknown[] = [ftsQuery];
        if (options.docId) {
          sql += " AND c.doc_id = ?";
          allParams.push(options.docId);
        }
        sql += categoryFilter;
        if (options.category) allParams.push(options.category);
        sql += " ORDER BY rank LIMIT ?";
        allParams.push(limit);
        rows = shard.database.prepare(sql).all(...allParams as string[]) as unknown as SearchChunkRow[];
      }

      rows.forEach((row, index) => {
        const existing = merged.get(row.chunk_id);
        const score = 1 / (RRF_K + index + 1);
        if (existing) existing.score += score;
        else merged.set(row.chunk_id, { row, score });
      });
    }
    return [...merged.values()]
      .sort((left, right) => {
        const scoreDifference = right.score - left.score;
        if (scoreDifference !== 0) return scoreDifference;
        return searchTermCoverage(query, right.row) - searchTermCoverage(query, left.row);
      })
      .slice(0, limit)
      .map(({ row, score }) => ({ ...row, score }));
  }

  private async searchChunksVector(query: string, options: SearchOptions, limit: number): Promise<SearchChunkRow[]> {
    const embedder = this.embedder;
    if (!embedder) return [];
    const [queryVector] = await embedder.embed([query]);
    if (!queryVector) return [];
    const bestByChunk = new Map<string, { row: SearchChunkRow & { vector: Uint8Array; part: number }; score: number }>();
    if (options.category && this.options.databaseCategory && options.category !== this.options.databaseCategory) return [];
    for (const shard of this.searchIndex!.shards()) {
      const filters: string[] = [];
      const params: unknown[] = [embedder.model];
      if (options.docId) {
        filters.push("c.doc_id = ?");
        params.push(options.docId);
      }
      if (options.parserMethod) {
        filters.push("c.parser_method = ?");
        params.push(options.parserMethod);
      }
      if (options.category) {
        filters.push("c.category = ?");
        params.push(options.category);
      }
      const sql = `
        SELECT c.*, e.vector, e.part
        FROM chunk_embeddings e
        JOIN chunks c ON c.chunk_id = e.chunk_id
        WHERE e.model = ?${filters.length > 0 ? ` AND ${filters.join(" AND ")}` : ""}
      `;
      const rows = shard.database.prepare(sql).all(...params as string[]) as unknown as Array<SearchChunkRow & { vector: Uint8Array; part: number }>;
      for (const row of rows) {
        const score = cosineSimilarity(queryVector, decodeVector(row.vector));
        const existing = bestByChunk.get(row.chunk_id);
        if (!existing || score > existing.score) {
          bestByChunk.set(row.chunk_id, { row, score });
        }
      }
    }
    return [...bestByChunk.values()]
      .filter((entry) => entry.score >= MIN_VECTOR_SIMILARITY)
      .sort((left, right) => right.score - left.score)
      .slice(0, limit)
      .map(({ row, score }) => {
        const { vector: _vector, part: _part, ...rest } = row;
        return { ...rest, score };
      });
  }

  async reindexSearch(): Promise<{ documents: number; chunks: number; embeddings: number }> {
    await this.ensure();
    if (!this.searchEnabled) {
      throw new Error("search is disabled (KNOWLEDGE_SEARCH=off)");
    }
    const rows = this.database!.prepare(
      "SELECT doc_id, item_id, capture_id, parser_version, parser_method, parser_profile FROM documents"
    ).all() as Array<{
      doc_id: string;
      item_id: string;
      capture_id: string;
      parser_version: string | null;
      parser_method: string | null;
      parser_profile: string | null;
    }>;
    const loaded: Array<{ row: typeof rows[number]; document: KnowledgeDocument }> = [];
    for (const row of rows) {
      const document = await this.loadDocument(row.doc_id);
      if (document) loaded.push({ row, document });
    }
    const now = new Date().toISOString();
    this.searchIndex!.clearAll();
    let counted = 0;
    for (const { row, document } of loaded) {
      const chunks = this.replaceChunks(document, undefined, row.item_id, row.capture_id, {
        version: row.parser_version ?? "reindex",
        method: row.parser_method ?? "unknown",
        profile: row.parser_profile
      }, now);
      await this.searchIndex!.replaceDocument(row.item_id, row.doc_id, chunks);
      counted += chunks.length;
    }
    const indexed = await this.indexPendingEmbeddings();
    return { documents: loaded.length, chunks: counted, embeddings: indexed.embedded };
  }

  private buildTrace(query: string, chunk: SearchChunkRow) {
    // simplified trace — matches original behavior
    const terms = extractQueryTerms(query);
    const matchedTerms = terms.filter((t) =>
      (typeof chunk.title === "string" && chunk.title.toLowerCase().includes(t)) ||
      (typeof chunk.text === "string" && chunk.text.toLowerCase().includes(t))
    );
    const titleMatches = terms.filter((t) => typeof chunk.title === "string" && chunk.title.toLowerCase().includes(t)).length;
    const headingMatches = terms.filter((t) => typeof chunk.heading_path === "string" && (chunk.heading_path as string).toLowerCase().includes(t)).length;
    const textLower = typeof chunk.text === "string" ? chunk.text.toLowerCase() : "";
    const hasAll = terms.every((t) => textLower.includes(t));
    return {
      queryTerms: terms,
      matchedTerms,
      termCoverage: terms.length > 0 ? matchedTerms.length / terms.length : 1,
      bm25Score: (chunk.score as number) ?? 0,
      rankingScore: (chunk.score as number) ?? 0,
      titleMatches,
      headingMatches,
      phraseMatched: hasAll
    };
  }

  // ── embeddings ─────────────────────────────────────────────────────────

  private async embedAndStore(chunks: ChunkForEmbedding[]): Promise<number> {
    const embedder = this.embedder;
    if (!embedder || chunks.length === 0) return 0;
    const inputs = buildChunkEmbeddingInputs(chunks);
    if (inputs.length === 0) return chunks.length;
    try {
      const vectors = await embedder.embed(inputs.map((input) => input.text));
      if (vectors.length !== inputs.length) {
        throw new Error(`embedding returned ${vectors.length} vectors for ${inputs.length} parts`);
      }
      await this.saveChunkEmbeddings(inputs, vectors, embedder.model);
      return chunks.length;
    } catch (error) {
      console.warn(`[knowledge-store] embedding skipped: ${error instanceof Error ? error.message : String(error)}`);
      return 0;
    }
  }

  private async saveChunkEmbeddings(inputs: ChunkEmbeddingInput[], vectors: Float32Array[], model: string): Promise<void> {
    if (inputs.length !== vectors.length) {
      throw new Error(`cannot save ${vectors.length} embeddings for ${inputs.length} parts`);
    }
    const groups = new Map<string, { inputs: ChunkEmbeddingInput[]; vectors: Float32Array[] }>();
    for (let index = 0; index < inputs.length; index += 1) {
      const itemId = inputs[index].itemId;
      const group = groups.get(itemId) ?? { inputs: [], vectors: [] };
      group.inputs.push(inputs[index]);
      group.vectors.push(vectors[index]);
      groups.set(itemId, group);
    }
    for (const [itemId, group] of groups) {
      await this.searchIndex!.saveEmbeddings(itemId, group.inputs.map((input) => ({
        chunkId: input.chunkId,
        part: input.part,
        contentHash: input.contentHash
      })), group.vectors, model);
    }
  }

  async indexPendingEmbeddings(options: { force?: boolean } = {}): Promise<{ embedded: number; pending: number }> {
    await this.ensure();
    const embedder = this.embedder;
    if (!embedder) return { embedded: 0, pending: 0 };
    const batchSize = 16;
    let embedded = 0;
    let pending = 0;
    for (const shard of this.searchIndex!.shards()) {
      if (options.force) shard.database.prepare("DELETE FROM chunk_embeddings WHERE model = ?").run(embedder.model);
      const rows = shard.database.prepare(`
        SELECT c.item_id, c.chunk_id, c.text, c.content_hash
        FROM chunks c
        WHERE NOT EXISTS (
          SELECT 1 FROM chunk_embeddings e
          WHERE e.chunk_id = c.chunk_id AND e.model = ? AND e.chunk_hash = c.content_hash
        )
        ORDER BY c.rowid
      `).all(embedder.model) as Array<{
        item_id: string;
        chunk_id: string;
        text: string;
        content_hash: string;
      }>;
      for (let offset = 0; offset < rows.length; offset += batchSize) {
        const batch = rows.slice(offset, offset + batchSize);
        const inputs = buildChunkEmbeddingInputs(batch.map((row) => ({
          itemId: row.item_id,
          chunkId: row.chunk_id,
          contentHash: row.content_hash,
          text: row.text
        })));
        const vectors = await embedder.embed(inputs.map((input) => input.text));
        await this.saveChunkEmbeddings(inputs, vectors, embedder.model);
        embedded += batch.length;
      }
      pending += (shard.database.prepare(`
        SELECT COUNT(*) AS count
        FROM chunks c
        WHERE NOT EXISTS (
          SELECT 1 FROM chunk_embeddings e
          WHERE e.chunk_id = c.chunk_id AND e.model = ? AND e.chunk_hash = c.content_hash
        )
      `).get(embedder.model) as { count: number }).count;
    }
    return { embedded, pending };
  }

  async embeddingStats(): Promise<{ model?: string; chunks: number; vectors: number; pending: number }> {
    await this.ensure();
    const shards = this.searchIndex!.shards();
    const chunks = shards.reduce((sum, shard) => sum + (shard.database.prepare("SELECT COUNT(*) AS count FROM chunks").get() as { count: number }).count, 0);
    const embedder = this.embedder;
    if (!embedder) {
      return { chunks, vectors: 0, pending: chunks };
    }
    const vectors = shards.reduce((sum, shard) => sum + (shard.database.prepare(
      "SELECT COUNT(*) AS count FROM chunk_embeddings WHERE model = ?"
    ).get(embedder.model) as { count: number }).count, 0);
    const pending = shards.reduce((sum, shard) => sum + (shard.database.prepare(`
        SELECT COUNT(*) AS count
        FROM chunks c
        WHERE NOT EXISTS (
          SELECT 1 FROM chunk_embeddings e
          WHERE e.chunk_id = c.chunk_id AND e.model = ? AND e.chunk_hash = c.content_hash
        )
      `).get(embedder.model) as { count: number }).count, 0);
    return {
      model: embedder.model,
      chunks,
      vectors,
      pending
    };
  }

  // ── chunks ─────────────────────────────────────────────────────────────

  private replaceChunks(
    document: KnowledgeDocument,
    rawdoc: RawDoc | undefined,
    itemId: string,
    captureId: string,
    parserInfo: { version: string; method: string; profile: string | null },
    now: string
  ): SearchChunkRecord[] {
    const chunks = buildChunks(document);
    const aliases = this.loadAliasInfo(itemId);
    const item = this.database!.prepare("SELECT source_type, category FROM items WHERE item_id = ?").get(itemId) as { source_type?: string; category?: string } | undefined;
    return chunks.map((chunk, index) => ({
      chunk_id: chunk.chunkId,
      doc_id: document.doc_id,
      item_id: itemId,
      capture_id: captureId,
      chunk_index: index,
      title: document.meta.title,
      page_title: document.meta.page_title ?? null,
      source_url: document.meta.source.url ?? null,
      normalized_url: aliases.normalizedUrl ?? null,
      source_type: rawdoc?.source_type ?? item?.source_type ?? null,
      category: item?.category ?? this.options.databaseCategory ?? "default",
      heading_path: chunk.headingPath ?? null,
      section_ids_json: JSON.stringify(chunk.sectionIds),
      text: chunk.text,
      token_estimate: chunk.tokenEstimate,
      char_count: chunk.charCount,
      parser_version: parserInfo.version,
      parser_method: parserInfo.method,
      parser_profile: parserInfo.profile,
      content_hash: chunk.contentHash,
      created_at: now,
      updated_at: now
    }));
  }

  private embeddingInputs(chunks: SearchChunkRecord[]): ChunkForEmbedding[] {
    return chunks.map((chunk) => ({
      itemId: chunk.item_id,
      chunkId: chunk.chunk_id,
      contentHash: chunk.content_hash,
      text: chunk.text
    }));
  }

  // Run inside the transaction that switches the item's active document.
  private replaceActiveDocument(previous: string, next: string): void {
    this.moveAnnotationRows(previous, next);
    this.moveTranslationRows(previous, next);
    this.database!.prepare("DELETE FROM documents WHERE doc_id = ?").run(previous);
  }

  private async finishDocumentReplacement(
    itemId: string,
    docId: string,
    chunks: SearchChunkRecord[],
    replacedDocId?: string
  ): Promise<void> {
    if (replacedDocId) {
      this.invalidateDocument(replacedDocId);
      this.invalidateDocument(docId);
    }
    await this.searchIndex!.replaceDocument(itemId, docId, chunks, replacedDocId ? [replacedDocId] : []);
  }

  // ── translations ───────────────────────────────────────────────────────

  async loadTranslation(docId: string, targetLang: string): Promise<TranslationRecord | undefined> {
    await this.ensure();
    return this.database!.prepare(
      "SELECT * FROM translations WHERE doc_id = ? AND target_lang = ?"
    ).get(docId, targetLang) as unknown as TranslationRecord | undefined;
  }

  async loadTranslationParts(docId: string, targetLang: string): Promise<TranslationPartRecord[]> {
    await this.ensure();
    return this.database!.prepare(
      "SELECT * FROM translation_parts WHERE doc_id = ? AND target_lang = ? ORDER BY part_index ASC"
    ).all(docId, targetLang) as unknown as TranslationPartRecord[];
  }

  async loadTranslationsForDoc(docId: string): Promise<TranslationRecord[]> {
    await this.ensure();
    return this.database!.prepare(
      "SELECT * FROM translations WHERE doc_id = ? ORDER BY updated_at DESC"
    ).all(docId) as unknown as TranslationRecord[];
  }

  async loadTranslationPart(partId: string): Promise<TranslationPartRecord | undefined> {
    await this.ensure();
    return this.database!.prepare(
      "SELECT * FROM translation_parts WHERE part_id = ?"
    ).get(partId) as unknown as TranslationPartRecord | undefined;
  }

  async upsertTranslation(input: TranslationUpsertInput): Promise<TranslationRecord> {
    await this.ensure();
    const now = new Date().toISOString();
    return this.database!.prepare(`
      INSERT INTO translations (
        translation_id, doc_id, item_id, target_lang, source_lang, model, prompt_version,
        plan_hash, plan_options_json, unit_count, status, error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(doc_id, target_lang) DO UPDATE SET
        item_id = excluded.item_id,
        source_lang = excluded.source_lang,
        model = excluded.model,
        prompt_version = excluded.prompt_version,
        plan_hash = excluded.plan_hash,
        plan_options_json = excluded.plan_options_json,
        unit_count = excluded.unit_count,
        status = excluded.status,
        error = excluded.error,
        updated_at = excluded.updated_at
      RETURNING *
    `).get(
      input.translationId,
      input.docId,
      input.itemId,
      input.targetLang,
      input.sourceLang,
      input.model,
      input.promptVersion,
      input.planHash,
      input.planOptionsJson ?? "{}",
      input.unitCount,
      input.status,
      input.error ?? null,
      now,
      now
    ) as unknown as TranslationRecord;
  }

  async replaceTranslationParts(
    translationId: string,
    parts: TranslationPartInput[]
  ): Promise<{ removed: number }> {
    await this.ensure();
    let removed = 0;
    this.database!.exec("BEGIN");
    try {
      if (parts.length === 0) {
        removed = this.database!.prepare(
          "DELETE FROM translation_parts WHERE translation_id = ?"
        ).run(translationId).changes as number;
      } else {
        const keep = parts.map((part) => part.partId);
        const placeholders = keep.map(() => "?").join(", ");
        removed = this.database!.prepare(
          `DELETE FROM translation_parts WHERE translation_id = ? AND part_id NOT IN (${placeholders})`
        ).run(translationId, ...keep).changes as number;
      }
      for (const part of parts) {
        this.upsertTranslationPartWithinTransaction(part);
      }
      this.database!.exec("COMMIT");
    } catch (error) {
      this.database!.exec("ROLLBACK");
      throw error;
    }
    return { removed };
  }

  async saveTranslationPart(part: TranslationPartInput): Promise<void> {
    await this.ensure();
    this.database!.exec("BEGIN");
    try {
      this.upsertTranslationPartWithinTransaction(part);
      this.database!.exec("COMMIT");
    } catch (error) {
      this.database!.exec("ROLLBACK");
      throw error;
    }
  }

  private upsertTranslationPartWithinTransaction(part: TranslationPartInput): void {
    const now = new Date().toISOString();
    const content = part.content == null ? null : JSON.stringify(part.content);
    this.database!.prepare(`
      INSERT INTO translation_parts (
        part_id, translation_id, doc_id, target_lang, part_index, scope_section_id,
        start_section_id, end_section_id, start_section_index, end_section_index,
        section_ids_json, source_hash, source_chars, source_lang, content, content_format,
        status, origin, attempts, error, edited_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'blocks-v1', ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(part_id) DO UPDATE SET
        part_index = excluded.part_index,
        scope_section_id = excluded.scope_section_id,
        start_section_id = excluded.start_section_id,
        end_section_id = excluded.end_section_id,
        start_section_index = excluded.start_section_index,
        end_section_index = excluded.end_section_index,
        section_ids_json = excluded.section_ids_json,
        source_hash = excluded.source_hash,
        source_chars = excluded.source_chars,
        source_lang = excluded.source_lang,
        content = CASE
          WHEN translation_parts.origin = 'human' AND translation_parts.content IS NOT NULL AND excluded.origin <> 'human'
          THEN translation_parts.content ELSE excluded.content END,
        status = CASE
          WHEN translation_parts.origin = 'human' AND translation_parts.content IS NOT NULL AND excluded.origin <> 'human'
          THEN translation_parts.status ELSE excluded.status END,
        origin = CASE
          WHEN translation_parts.origin = 'human' AND translation_parts.content IS NOT NULL AND excluded.origin <> 'human'
          THEN translation_parts.origin ELSE excluded.origin END,
        attempts = excluded.attempts,
        error = excluded.error,
        edited_at = excluded.edited_at,
        updated_at = excluded.updated_at
    `).run(
      part.partId,
      part.translationId,
      part.docId,
      part.targetLang,
      part.partIndex,
      part.scopeSectionId,
      part.startSectionId,
      part.endSectionId,
      part.startSectionIndex,
      part.endSectionIndex,
      JSON.stringify(part.sectionIds),
      part.sourceHash,
      part.sourceChars,
      part.sourceLang,
      content,
      part.status,
      part.origin ?? "ai",
      part.attempts ?? 0,
      part.error ?? null,
      part.editedAt ?? null,
      now,
      now
    );
  }

  async translationPartCounts(translationId: string): Promise<{
    total: number;
    done: number;
    failed: number;
    pending: number;
    running: number;
    stale: number;
  }> {
    await this.ensure();
    const row = this.database!.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
        SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS running,
        SUM(CASE WHEN status = 'stale' THEN 1 ELSE 0 END) AS stale
      FROM translation_parts WHERE translation_id = ?
    `).get(translationId) as {
      total: number;
      done: number | null;
      failed: number | null;
      pending: number | null;
      running: number | null;
      stale: number | null;
    } | undefined;
    return {
      total: row?.total ?? 0,
      done: row?.done ?? 0,
      failed: row?.failed ?? 0,
      pending: row?.pending ?? 0,
      running: row?.running ?? 0,
      stale: row?.stale ?? 0
    };
  }

  async updateTranslationAggregate(    translationId: string,
    patch: {
      status?: TranslationStatus;
      error?: string | null;
      planHash?: string;
      planOptionsJson?: string;
      unitCount?: number;
      model?: string;
      promptVersion?: string;
      sourceLang?: string | null;
    } = {}
  ): Promise<void> {
    await this.ensure();
    const assignments: string[] = ["updated_at = ?"];
    const values: Array<string | number | null> = [new Date().toISOString()];
    if (patch.status !== undefined) { assignments.push("status = ?"); values.push(patch.status); }
    if (patch.error !== undefined) { assignments.push("error = ?"); values.push(patch.error); }
    if (patch.planHash !== undefined) { assignments.push("plan_hash = ?"); values.push(patch.planHash); }
    if (patch.planOptionsJson !== undefined) { assignments.push("plan_options_json = ?"); values.push(patch.planOptionsJson); }
    if (patch.unitCount !== undefined) { assignments.push("unit_count = ?"); values.push(patch.unitCount); }
    if (patch.model !== undefined) { assignments.push("model = ?"); values.push(patch.model); }
    if (patch.promptVersion !== undefined) { assignments.push("prompt_version = ?"); values.push(patch.promptVersion); }
    if (patch.sourceLang !== undefined) { assignments.push("source_lang = ?"); values.push(patch.sourceLang); }
    values.push(translationId);
    this.database!.prepare(
      `UPDATE translations SET ${assignments.join(", ")} WHERE translation_id = ?`
    ).run(...values);
  }

  async deleteTranslation(docId: string, targetLang: string): Promise<boolean> {
    await this.ensure();
    const translation = await this.loadTranslation(docId, targetLang);
    if (!translation) return false;
    this.database!.exec("BEGIN");
    try {
      this.database!.prepare("DELETE FROM translation_parts WHERE translation_id = ?").run(translation.translation_id);
      this.database!.prepare("DELETE FROM translations WHERE translation_id = ?").run(translation.translation_id);
      this.database!.exec("COMMIT");
    } catch (error) {
      this.database!.exec("ROLLBACK");
      throw error;
    }
    this.publish({ topic: "translations", docId, targetLang });
    return true;
  }

  async deleteTranslationsForDoc(docId: string): Promise<void> {
    await this.ensure();
    const rows = this.database!.prepare(
      "SELECT translation_id FROM translations WHERE doc_id = ?"
    ).all(docId) as Array<{ translation_id: string }>;
    for (const row of rows) {
      this.database!.prepare("DELETE FROM translation_parts WHERE translation_id = ?").run(row.translation_id);
    }
    this.database!.prepare("DELETE FROM translations WHERE doc_id = ?").run(docId);
  }

  async migrateTranslations(oldDocId: string, newDocId: string): Promise<number> {
    await this.ensure();
    if (oldDocId === newDocId) return 0;
    this.database!.exec("BEGIN");
    let count: number;
    try {
      count = this.moveTranslationRows(oldDocId, newDocId);
      this.database!.exec("COMMIT");
    } catch (error) {
      this.database!.exec("ROLLBACK");
      throw error;
    }
    if (count) {
      this.publish({ topic: "translations", docId: oldDocId, targetLang: null });
      this.publish({ topic: "translations", docId: newDocId, targetLang: null });
    }
    return count;
  }

  private moveTranslationRows(oldDocId: string, newDocId: string): number {
    const now = new Date().toISOString();
    const { changes } = this.database!.prepare(
      "UPDATE translations SET doc_id = ?, status = 'stale', updated_at = ? WHERE doc_id = ?"
    ).run(newDocId, now, oldDocId);
    this.database!.prepare(
      "UPDATE translation_parts SET doc_id = ?, status = 'stale', updated_at = ? WHERE doc_id = ?"
    ).run(newDocId, now, oldDocId);
    return Number(changes);
  }

  // ── annotations ────────────────────────────────────────────────────────

  async loadAnnotationAnchor(docId: string, annotationId: string): Promise<{ section_id: string; text_ref: string | null } | undefined> {
    await this.ensure();
    return this.database!.prepare(
      "SELECT section_id, text_ref FROM annotations WHERE annotation_id = ? AND doc_id = ? AND orphaned = 0"
    ).get(annotationId, docId) as { section_id: string; text_ref: string | null } | undefined;
  }

  async loadAnnotations(docId: string): Promise<Annotation[]> {
    await this.ensure();
    const rows = this.database!.prepare(
      "SELECT * FROM annotations WHERE doc_id = ? AND orphaned = 0 ORDER BY created_at ASC"
    ).all(docId) as unknown as Array<Annotation & {
      author_name: string | null;
      author_source: string | null;
      author_color: string | null;
      status: string | null;
    }>;
    return rows.map((row) => {
      const { author_name, author_source, author_color, status, orphaned, ...annotation } = row;
      const source = author_source === "extension" || author_source === "mcp" || author_source === "system"
        ? author_source
        : "legacy";
      const base = {
        ...annotation,
        ...(orphaned ? { orphaned: true } : {}),
        created_by: {
          name: author_name?.trim() || "convexwf",
          source,
          ...(author_color ? { color: author_color } : {})
        }
      };
      if (base.type === "todo") {
        return {
          ...base,
          status: status === "done" ? "done" : "open"
        } as Annotation;
      }
      return base as Annotation;
    });
  }

  private readonly annotationWrites = new WriteQueue();

  private checkAnnotationVersion(docId: string, id: string, expected?: string): void {
    if (expected === undefined) return;
    const row = this.database!.prepare("SELECT updated_at FROM annotations WHERE doc_id = ? AND annotation_id = ?")
      .get(docId, id) as { updated_at: string } | undefined;
    if (!row || JSON.stringify(row.updated_at) !== expected) throw new AnnotationConflictError();
  }

  async saveAnnotation(docId: string, annotation: Annotation, ifMatch?: string): Promise<boolean> {
    return this.annotationWrites.run(docId, () => this.persistAnnotation(docId, annotation, false, ifMatch));
  }

  async importAnnotation(docId: string, annotation: Annotation): Promise<boolean> {
    return this.annotationWrites.run(docId, () => this.persistAnnotation(docId, annotation, true));
  }

  private async persistAnnotation(
    docId: string,
    annotation: Annotation,
    preserveTimestamps: boolean,
    ifMatch?: string
  ): Promise<boolean> {
    await this.ensure();
    this.checkAnnotationVersion(docId, annotation.annotation_id, ifMatch);
    if (annotation.type === "highlight") {
      const duplicate = this.database!.prepare(`
        SELECT annotation_id FROM annotations
        WHERE doc_id = ? AND section_id = ? AND type = 'highlight' AND text_ref = ?
        LIMIT 1
      `).get(docId, annotation.section_id, annotation.text_ref) as { annotation_id: string } | undefined;
      if (duplicate && duplicate.annotation_id !== annotation.annotation_id) return false;
    }
    if (annotation.type === "note") {
      const duplicate = this.database!.prepare(`
        SELECT annotation_id FROM annotations
        WHERE doc_id = ? AND section_id = ? AND type = 'note'
          AND COALESCE(text_ref, '') = COALESCE(?, '')
          AND COALESCE(note, '') = COALESCE(?, '')
          AND lower(trim(author_name)) = lower(trim(?))
        LIMIT 1
      `).get(
        docId,
        annotation.section_id,
        annotation.text_ref ?? null,
        annotation.note,
        annotation.created_by?.name ?? "convexwf"
      ) as { annotation_id: string } | undefined;
      if (duplicate && duplicate.annotation_id !== annotation.annotation_id) return false;
    }
    const previous = this.database!.prepare("SELECT doc_id, updated_at FROM annotations WHERE annotation_id = ?")
      .get(annotation.annotation_id) as { doc_id: string; updated_at: string } | undefined;
    if (previous && previous.doc_id !== docId) return false;
    const now = new Date(Math.max(Date.now(), (Date.parse(previous?.updated_at ?? "") || 0) + 1)).toISOString();
    const target = resolveInsideRoot(this.root, `annotations/${docId}.json`);
    await mkdir(dirname(target), { recursive: true });
    let file: AnnotationFile;
    try {
      const raw = JSON.parse(await readFile(target, "utf-8")) as AnnotationFile;
      file = AnnotationFileSchema.parse(raw);
    } catch {
      file = { doc_id: docId, version: 0, updated_at: now, annotations: [] };
    }
    const existingIdx = file.annotations.findIndex((a) => a.annotation_id === annotation.annotation_id);
    const existing = existingIdx >= 0 ? file.annotations[existingIdx] : undefined;
    if (preserveTimestamps && existing &&
        Date.parse(existing.updated_at) > Date.parse(annotation.updated_at)) {
      return false;
    }
    const defaultCreator = annotation.type === "summary"
      ? { ...LEGACY_ANNOTATION_CREATOR, source: "system" as const }
      : LEGACY_ANNOTATION_CREATOR;
    const nextAnnotation = preserveTimestamps
      ? { ...annotation, doc_id: docId, created_by: annotation.created_by ?? defaultCreator }
      : {
          ...annotation,
          doc_id: docId,
          created_by: annotation.created_by ?? defaultCreator,
          updated_at: now,
          ...(!annotation.created_at ? { created_at: now } : {})
        };
    if (existingIdx >= 0) {
      file.annotations[existingIdx] = nextAnnotation;
    } else {
      file.annotations.push(nextAnnotation);
    }
    file.version++;
    file.updated_at = now;

    const dbAnnotation = {
      annotation_id: nextAnnotation.annotation_id,
      doc_id: docId,
      section_id: nextAnnotation.section_id,
      type: nextAnnotation.type,
      text_ref: getTextRef(nextAnnotation),
      note: getNote(nextAnnotation),
      color: getColor(nextAnnotation),
      label: getLabel(nextAnnotation),
      ai_model: getAiModel(nextAnnotation),
      summary_level: getSummaryLevel(nextAnnotation),
      status: getStatus(nextAnnotation),
      author_name: nextAnnotation.created_by?.name ?? "convexwf",
      author_source: nextAnnotation.created_by?.source ?? "legacy",
      author_color: nextAnnotation.created_by?.color ?? getColor(nextAnnotation),
      orphaned: nextAnnotation.orphaned ? 1 : 0,
      created_at: nextAnnotation.created_at,
      updated_at: nextAnnotation.updated_at
    };
    this.checkAnnotationVersion(docId, annotation.annotation_id, ifMatch);
    this.database!.prepare(`
      INSERT INTO annotations (annotation_id, doc_id, section_id, type, text_ref, note, color, label, ai_model, summary_level, status, author_name, author_source, author_color, orphaned, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(annotation_id) DO UPDATE SET
        section_id = excluded.section_id,
        type = excluded.type,
        text_ref = excluded.text_ref,
        note = excluded.note,
        color = excluded.color,
        label = excluded.label,
        ai_model = excluded.ai_model,
        summary_level = excluded.summary_level,
        status = excluded.status,
        author_name = excluded.author_name,
        author_source = excluded.author_source,
        author_color = excluded.author_color,
        orphaned = excluded.orphaned,
        updated_at = excluded.updated_at
    `).run(
      dbAnnotation.annotation_id, dbAnnotation.doc_id, dbAnnotation.section_id,
      dbAnnotation.type, dbAnnotation.text_ref, dbAnnotation.note, dbAnnotation.color,
      dbAnnotation.label, dbAnnotation.ai_model, dbAnnotation.summary_level, dbAnnotation.status,
      dbAnnotation.author_name, dbAnnotation.author_source, dbAnnotation.author_color,
      dbAnnotation.orphaned, dbAnnotation.created_at, dbAnnotation.updated_at
    );
    this.publish({ topic: "annotations", docId });
    await writeFile(target, JSON.stringify(file, null, 2), "utf-8");
    return true;
  }

  async deleteAnnotation(docId: string, annotationId: string, ifMatch?: string): Promise<void> {
    await this.annotationWrites.run(docId, () => this.deleteAnnotationRecord(docId, annotationId, ifMatch));
  }

  private async deleteAnnotationRecord(docId: string, annotationId: string, ifMatch?: string): Promise<void> {
    await this.ensure();
    this.checkAnnotationVersion(docId, annotationId, ifMatch);
    const { changes } = this.database!.prepare("DELETE FROM annotations WHERE annotation_id = ? AND doc_id = ?").run(annotationId, docId);
    if (changes) this.publish({ topic: "annotations", docId });
    const target = resolveInsideRoot(this.root, `annotations/${docId}.json`);
    try {
      const raw = JSON.parse(await readFile(target, "utf-8")) as AnnotationFile;
      raw.annotations = raw.annotations.filter((a) => a.annotation_id !== annotationId);
      raw.version++;
      raw.updated_at = new Date().toISOString();
      await writeFile(target, JSON.stringify(raw, null, 2), "utf-8");
    } catch { /* file might not exist */ }
  }

  async deleteAnnotationsForDoc(docId: string): Promise<void> {
    await this.annotationWrites.run(docId, async () => {
      await this.ensure();
      const { changes } = this.database!.prepare("DELETE FROM annotations WHERE doc_id = ?").run(docId);
      if (changes) this.publish({ topic: "annotations", docId });
    });
  }

  async migrateAnnotations(oldDocId: string, newDocId: string, _document: KnowledgeDocument): Promise<number> {
    await this.ensure();
    const count = this.moveAnnotationRows(oldDocId, newDocId);
    if (count && oldDocId !== newDocId) {
      this.publish({ topic: "annotations", docId: oldDocId });
      this.publish({ topic: "annotations", docId: newDocId });
    }
    return count;
  }

  private moveAnnotationRows(oldDocId: string, newDocId: string): number {
    return Number(this.database!.prepare(
      "UPDATE annotations SET doc_id = ? WHERE doc_id = ? AND orphaned = 0"
    ).run(newDocId, oldDocId).changes);
  }

  async listAnnotationItems(): Promise<
    Array<{
      item_id: string;
      doc_id: string;
      normalized_url?: string;
      title?: string;
      page_title?: string;
      annotation_count: number;
      types: Record<string, number>;
    }>
  > {
    await this.ensure();
    const rows = this.database!.prepare(
      `SELECT
        i.item_id,
        i.active_doc_id AS doc_id,
        d.title,
        d.page_title,
        COUNT(*) AS annotation_count,
        MAX(CASE WHEN ia.alias_type = 'normalized_url' THEN ia.alias_value END) AS normalized_url
      FROM annotations a
      JOIN items i ON i.active_doc_id = a.doc_id
      LEFT JOIN documents d ON d.doc_id = a.doc_id
      LEFT JOIN item_aliases ia ON ia.item_id = i.item_id
      WHERE a.orphaned = 0
        AND i.item_type = 'document'
        AND i.active_doc_id IS NOT NULL
      GROUP BY i.item_id, i.active_doc_id, d.title, d.page_title
      ORDER BY annotation_count DESC, i.updated_at DESC`
    ).all() as Array<{
      item_id: string;
      doc_id: string;
      title: string | null;
      page_title: string | null;
      annotation_count: number;
      normalized_url: string | null;
    }>;
    const typeRows = this.database!.prepare(
      `SELECT
        i.item_id,
        a.type,
        COUNT(*) AS annotation_count
      FROM annotations a
      JOIN items i ON i.active_doc_id = a.doc_id
      WHERE a.orphaned = 0
        AND i.item_type = 'document'
        AND i.active_doc_id IS NOT NULL
      GROUP BY i.item_id, a.type`
    ).all() as Array<{ item_id: string; type: string; annotation_count: number }>;
    const typesByItem = new Map<string, Record<string, number>>();
    for (const row of typeRows) {
      const current = typesByItem.get(row.item_id) ?? {};
      current[row.type] = row.annotation_count;
      typesByItem.set(row.item_id, current);
    }
    return rows.map((r) => ({
      item_id: r.item_id,
      doc_id: r.doc_id,
      normalized_url: r.normalized_url ?? undefined,
      title: r.title ?? undefined,
      page_title: r.page_title ?? undefined,
      annotation_count: r.annotation_count,
      types: typesByItem.get(r.item_id) ?? {}
    }));
  }

  // ── maintenance ────────────────────────────────────────────────────────

  async scanMaintenance(): Promise<StoreMaintenanceScan> {
    await this.ensure();
    const databaseSize = (await Promise.all([
      stat(this.databasePath).catch(() => ({ size: -1 })),
      ...this.searchIndex!.shards().map((shard) => stat(shard.databasePath).catch(() => ({ size: -1 })))
    ])).reduce((sum, file) => sum + Math.max(file.size, 0), 0);
    const rawdocFiles = await countFiles(join(this.root, "rawdocs"));
    const documentFiles = await countFiles(join(this.root, "documents"));
    const outlineFiles = await countFiles(join(this.root, "outlines"));
    const markdownFiles = await countFiles(join(this.root, "markdown"));
    const assetFiles = await countFiles(join(this.root, "assets"));
    const tables = {
      knowledgeItems: this.countRows("items"),
      webItems: this.countRowsWhere("items", "item_type = 'document' AND source_type IN ('url', 'singlefile_html')"),
      epubMetadata: this.countRows("epub_metadata"),
      rawdocs: this.countRows("rawdocs"),
      documents: this.countRows("documents"),
      chunks: this.searchIndex!.shards().reduce((sum, shard) => sum + (shard.database.prepare(
        "SELECT COUNT(*) AS count FROM chunks"
      ).get() as { count: number }).count, 0),
      collections: this.countRowsWhere("items", "item_type = 'collection'"),
      collectionItems: this.countRows("collection_memberships"),
      batchJobs: this.countRows("batch_jobs"),
      batchItems: this.countRows("batch_items"),
      translations: this.countRows("translations"),
      translationParts: this.countRows("translation_parts")
    };
    const rows = Object.values(tables).reduce((sum, count) => sum + count, 0);
    const totalContentFiles = rawdocFiles + documentFiles + outlineFiles + markdownFiles + assetFiles;
    const parsedItems = this.countRowsWhere("items", "active_doc_id IS NOT NULL");
    const collectionItemRefs = this.countRowsWhere("collection_memberships", "member_item_id IS NOT NULL");
    const batchItemRefs = this.countRowsWhere("batch_items", "doc_id IS NOT NULL");

    return {
      storeRoot: this.root,
      scannedAt: new Date().toISOString(),
      database: { exists: databaseSize > 0, path: this.databasePath.slice(this.root.length + 1), sizeBytes: Math.max(databaseSize, 0) },
      tables,
      files: { rawdocs: rawdocFiles, documents: documentFiles, outlines: outlineFiles, markdown: markdownFiles, assets: assetFiles, totalContentFiles },
      totals: { rows, contentFiles: totalContentFiles },
      parsedResults: {
        parsedItems,
        parsedWebItems: this.countRowsWhere("items", "item_type = 'document' AND source_type IN ('url', 'singlefile_html') AND active_doc_id IS NOT NULL"),
        documentRows: tables.documents,
        chunkRows: tables.chunks,
        collectionItemRefs,
        batchItemRefs,
        derivedFiles: documentFiles + outlineFiles + markdownFiles + assetFiles
      }
    };
  }

  async clearAll(): Promise<StoreClearResponse> {
    await this.ensure();
    const before = await this.scanMaintenance();
    await this.clearAllRows();
    await this.removeAllContentFiles();
    const after = await this.scanMaintenance();
    return { cleared: true, mode: "all", before, after };
  }

  async clearAllRows(): Promise<void> {
    await this.ensure();
    this.database!.exec("BEGIN");
    try {
      this.database!.exec(`
        DELETE FROM translation_parts;
        DELETE FROM translations;
        DELETE FROM annotations;
        DELETE FROM collection_memberships;
        DELETE FROM batch_items;
        DELETE FROM batch_jobs;
        DELETE FROM documents;
        DELETE FROM rawdocs;
        DELETE FROM item_aliases;
        DELETE FROM epub_metadata;
        DELETE FROM items;
      `);
      this.database!.exec("COMMIT");
    } catch (error) {
      this.database!.exec("ROLLBACK");
      throw error;
    }
    this.invalidateDocument(null);
    this.searchIndex!.clearAll();
  }

  async removeAllContentFiles(): Promise<void> {
    await rm(join(this.root, "rawdocs"), { recursive: true }).catch(ignoreMissing);
    await rm(join(this.root, "documents"), { recursive: true }).catch(ignoreMissing);
    await rm(join(this.root, "outlines"), { recursive: true }).catch(ignoreMissing);
    await rm(join(this.root, "markdown"), { recursive: true }).catch(ignoreMissing);
    await rm(join(this.root, "assets"), { recursive: true }).catch(ignoreMissing);
    await rm(join(this.root, "annotations"), { recursive: true }).catch(ignoreMissing);
  }

  async clearParsedResults(): Promise<StoreClearParsedResponse> {
    await this.ensure();
    const before = await this.scanMaintenance();
    await this.clearParsedRows();
    await this.removeParsedContentFiles();
    const after = await this.scanMaintenance();
    return { cleared: true, mode: "parsed", before, after };
  }

  async clearParsedRows(): Promise<void> {
    await this.ensure();
    this.database!.exec("BEGIN");
    try {
      this.database!.exec(`
        DELETE FROM translation_parts;
        DELETE FROM translations;
        DELETE FROM annotations;
        DELETE FROM documents;
        UPDATE items SET active_doc_id = NULL, state = 'captured', parsed_at = NULL, updated_at = datetime('now');
      `);
      this.database!.exec("COMMIT");
    } catch (error) {
      this.database!.exec("ROLLBACK");
      throw error;
    }
    this.invalidateDocument(null);
    this.searchIndex!.clearAll();
  }

  async removeParsedContentFiles(): Promise<void> {
    await rm(join(this.root, "documents"), { recursive: true }).catch(ignoreMissing);
    await rm(join(this.root, "outlines"), { recursive: true }).catch(ignoreMissing);
    await rm(join(this.root, "markdown"), { recursive: true }).catch(ignoreMissing);
    await rm(join(this.root, "assets"), { recursive: true }).catch(ignoreMissing);
    await rm(join(this.root, "annotations"), { recursive: true }).catch(ignoreMissing);
  }

  async deleteDerivedArtifacts(docId: string): Promise<string[]> {
    const files: string[] = [];
    const markdownPath = resolveInsideRoot(this.root, `markdown/${docId}.md`);
    await unlink(markdownPath).then(() => files.push(`markdown/${docId}.md`)).catch(ignoreMissing);
    const annotationsPath = resolveInsideRoot(this.root, `annotations/${docId}.json`);
    await unlink(annotationsPath).then(() => files.push(`annotations/${docId}.json`)).catch(ignoreMissing);
    const outlinePath = resolveInsideRoot(this.root, outlinePathFor(docId));
    await unlink(outlinePath).then(() => files.push(outlinePathFor(docId))).catch(ignoreMissing);
    // delete document json
    const docPath = resolveInsideRoot(this.root, `documents/${docId}.json`);
    await unlink(docPath).then(() => files.push(`documents/${docId}.json`)).catch(ignoreMissing);
    return files;
  }

  async deleteCaptureArtifacts(captureId: string): Promise<string[]> {
    const files: string[] = [];
    for (const ext of ["html", "epub", "pdf", "json", "md"]) {
      const p = resolveInsideRoot(this.root, `rawdocs/${captureId}.${ext}`);
      await unlink(p).then(() => files.push(`rawdocs/${captureId}.${ext}`)).catch(ignoreMissing);
    }
    return files;
  }

  async deleteAssetsForDoc(docId: string): Promise<string[]> {
    const files: string[] = [];
    try {
      const doc = JSON.parse(await readFile(resolveInsideRoot(this.root, `documents/${docId}.json`), "utf-8")) as KnowledgeDocument;
      for (const section of doc.sections) {
        for (const asset of section.assets ?? []) {
          if (asset.asset_id) {
            if (await this.options.isAssetReferencedElsewhere?.(asset.asset_id, docId)) continue;
            const assetPath = resolveInsideRoot(this.root, `assets/${asset.asset_id}`);
            await unlink(assetPath).then(() => files.push(`assets/${asset.asset_id}`)).catch(ignoreMissing);
          }
        }
      }
    } catch {
      // document JSON might already be deleted — ignore
    }
    return files;
  }

  async hasAssetReference(assetId: string, excludingDocId: string): Promise<boolean> {
    await this.ensure();
    const rows = this.database!.prepare(
      "SELECT doc_id FROM documents WHERE doc_id <> ?"
    ).all(excludingDocId) as Array<{ doc_id: string }>;
    for (const row of rows) {
      const document = await this.readJson<KnowledgeDocument>(`documents/${row.doc_id}.json`).catch(() => undefined);
      if (document?.sections.some((section) => section.assets?.some((asset) => asset.asset_id === assetId))) {
        return true;
      }
    }
    return false;
  }

  // ── internal helpers ───────────────────────────────────────────────────

  private async readText(relativePath: string): Promise<string> {
    return readFile(resolveInsideRoot(this.root, relativePath), "utf-8");
  }

  private async readJson<T = unknown>(relativePath: string): Promise<T> {
    return JSON.parse(await this.readText(relativePath)) as T;
  }

  private async writeText(relativePath: string, data: string): Promise<void> {
    const path = resolveInsideRoot(this.root, relativePath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data, "utf-8");
  }

  private async writeJson(relativePath: string, data: unknown): Promise<void> {
    await this.writeText(relativePath, JSON.stringify(data, null, 2));
  }

  private async writeJsonIfMissing(relativePath: string, data: unknown): Promise<void> {
    const path = resolveInsideRoot(this.root, relativePath);
    const tempRelativePath = `${relativePath}.tmp-${makeId()}`;
    const tempPath = resolveInsideRoot(this.root, tempRelativePath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(tempPath, JSON.stringify(data, null, 2), { encoding: "utf-8", flag: "wx" });
    try {
      await link(tempPath, path);
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
    } finally {
      await unlink(tempPath).catch(ignoreMissing);
    }
  }

  private async writeBuffer(relativePath: string, data: Buffer): Promise<void> {
    const path = resolveInsideRoot(this.root, relativePath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data);
  }

  private countRows(table: string): number {
    return (this.database!.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as unknown as { count: number }).count;
  }

  private countRowsWhere(table: string, where: string): number {
    return (this.database!.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE ${where}`).get() as unknown as { count: number }).count;
  }
}

// ── Standalone functions ────────────────────────────────────────────────────

function knowledgeItemSourceType(sourceType: ItemRow["source_type"]): KnowledgeItem["sourceType"] {
  return sourceType === "virtual_collection" ? "url" : sourceType;
}

function knowledgeItemState(state: ItemRow["state"]): KnowledgeItem["state"] {
  return state === "empty" || state === "captured" ? "captured" : "parsed";
}

function toKnowledgeItem(
  row: ItemRow,
  extras: {
    normalizedUrl?: string;
    originalUrl?: string;
    canonicalUrl?: string;
    pageTitle?: string | null;
    contentTitle?: string | null;
    displayTitle?: string;
  } = {}
): KnowledgeItem {
  return {
    itemId: row.item_id,
    sourceType: knowledgeItemSourceType(row.source_type),
    identityHash: row.identity_key ?? "",
    activeRawdocId: row.active_capture_id ?? "",
    activeDocId: row.active_doc_id ?? undefined,
    normalizedUrl: extras.normalizedUrl,
    originalUrl: extras.originalUrl,
    canonicalUrl: extras.canonicalUrl,
    title: row.title ?? undefined,
    pageTitle: extras.pageTitle ?? undefined,
    contentTitle: extras.contentTitle ?? undefined,
    displayTitle: extras.displayTitle,
    subtitle: row.subtitle ?? undefined,
    creators: safeJsonArray(row.creators_json),
    language: row.language ?? undefined,
    tags: safeJsonArray(row.tags_json),
    category: row.category,
    state: knowledgeItemState(row.state),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    parsedAt: row.parsed_at ?? undefined,
    readingProgress: readingProgressFromJson(row.reading_progress_json)
  };
}

function computeDocumentStatistics(document: KnowledgeDocument): DocumentStatistics {
  const statistics: DocumentStatistics = {
    sectionCount: document.sections.length,
    headingCount: 0,
    paragraphCount: 0,
    tableCount: 0,
    figureCount: 0,
    imageCount: 0,
    assetCount: 0,
    charCount: 0
  };

  for (const section of document.sections) {
    if (section.type === "heading") statistics.headingCount += 1;
    if (section.type === "paragraph") statistics.paragraphCount += 1;
    if (section.type === "table") statistics.tableCount += 1;
    if (section.type === "figure") statistics.figureCount += 1;

    if (typeof section.content === "string") {
      statistics.charCount += section.content.length;
    }
    for (const item of section.items ?? []) {
      statistics.charCount += typeof item === "string" ? item.length : item.text.length;
    }
    if (Array.isArray(section.rows)) {
      statistics.charCount += JSON.stringify(section.rows).length;
    }
    for (const asset of section.assets ?? []) {
      statistics.assetCount += 1;
      statistics.imageCount += 1;
      statistics.charCount += (asset.alt ?? "").length + (asset.caption ?? "").length;
    }
  }

  return statistics;
}

async function countFiles(path: string): Promise<number> {
  let entries;
  try { entries = await readdir(path, { withFileTypes: true }); } catch { return 0; }
  const counts = await Promise.all(entries.map(async (entry) => {
    const child = join(path, entry.name);
    if (entry.isDirectory()) return countFiles(child);
    return entry.isFile() ? 1 : 0;
  }));
  return counts.reduce((sum, count) => sum + count, 0);
}

export function guessContentType(assetId: string): string {
  const ext = extname(assetId).toLowerCase();
  const map: Record<string, string> = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".gif": "image/gif", ".svg": "image/svg+xml", ".webp": "image/webp",
    ".pdf": "application/pdf"
  };
  return map[ext] ?? "application/octet-stream";
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

// ── Search/context helpers ─────────────────────────────────────────────────

function buildFtsQuery(input: string): { ftsQuery: string; params: unknown[] } {
  const trimmed = input.trim();
  const tokens = trimmed.split(/\s+/).filter(Boolean).map((t) => `"${t}"`);
  if (tokens.length === 0) return { ftsQuery: '""', params: [] };
  return { ftsQuery: tokens.join(" OR "), params: [] };
}

function splitSearchTerms(input: string): string[] {
  return input
    .trim()
    .split(/\s+/)
    .map((term) => term.replace(/^"+|"+$/g, ""))
    .filter((term) => term.length > 0);
}

const EMBEDDING_PART_CHARS = 420;

function buildChunkEmbeddingInputs(chunks: ChunkForEmbedding[]): ChunkEmbeddingInput[] {
  return chunks.flatMap((chunk) => buildEmbeddingParts(chunk.text).map((text, part) => ({
    itemId: chunk.itemId,
    chunkId: chunk.chunkId,
    part,
    contentHash: chunk.contentHash,
    text
  })));
}

function buildEmbeddingParts(text: string): string[] {
  const lines = text.split("\n");
  const header: string[] = [];
  let cursor = 0;
  while (cursor < lines.length && /^(Title|Source|Section):/.test(lines[cursor])) {
    header.push(lines[cursor]);
    cursor += 1;
  }
  const prefix = header.join("\n");
  const body = lines.slice(cursor).join("\n").trim();
  if (!body) return prefix ? [prefix] : [];
  if (body.length <= EMBEDDING_PART_CHARS) {
    return [[prefix, body].filter(Boolean).join("\n")];
  }
  const segments = body.split(/(?<=[。！？!?；;\n])/);
  const parts: string[] = [];
  let current = "";
  for (const segment of segments) {
    if (segment.length > EMBEDDING_PART_CHARS) {
      if (current) {
        parts.push(current);
        current = "";
      }
      for (let index = 0; index < segment.length; index += EMBEDDING_PART_CHARS) {
        parts.push(segment.slice(index, index + EMBEDDING_PART_CHARS));
      }
      continue;
    }
    if (current && current.length + segment.length > EMBEDDING_PART_CHARS) {
      parts.push(current);
      current = "";
    }
    current += segment;
  }
  if (current) parts.push(current);
  return parts
    .map((part) => [prefix, part].filter(Boolean).join("\n"))
    .filter((part) => part.trim().length > 0);
}

const RRF_K = 60;
const MIN_VECTOR_SIMILARITY = 0.2;

function fuseRankedChunks(
  ftsRows: SearchChunkRow[],
  vectorRows: SearchChunkRow[],
  limit: number
): SearchChunkRow[] {
  const entries = new Map<string, { row: SearchChunkRow; ftsRank?: number; vectorRank?: number }>();
  ftsRows.forEach((row, index) => {
    entries.set(row.chunk_id, { row, ftsRank: index });
  });
  vectorRows.forEach((row, index) => {
    const existing = entries.get(row.chunk_id);
    if (existing) {
      existing.vectorRank = index;
    } else {
      entries.set(row.chunk_id, { row, vectorRank: index });
    }
  });
  return [...entries.values()]
    .map(({ row, ftsRank, vectorRank }) => ({
      ...row,
      score: (ftsRank != null ? 1 / (RRF_K + ftsRank + 1) : 0)
        + (vectorRank != null ? 1 / (RRF_K + vectorRank + 1) : 0)
    }))
    .sort((left, right) => (right.score ?? 0) - (left.score ?? 0))
    .slice(0, limit);
}

function decodeVector(blob: Uint8Array): Float32Array {
  const copy = Uint8Array.from(blob);
  return new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4));
}

function extractQueryTerms(input: string): string[] {
  const terms = Array.from(input.matchAll(/[A-Za-z][A-Za-z0-9_.-]*|[0-9]+/g))
    .map((match) => normalizeForRanking(match[0].replace(/"/g, "")))
    .filter((term) => term && !RANKING_STOPWORDS.has(term));
  return [...new Set(terms)];
}

function searchTermCoverage(query: string, chunk: SearchChunkRow): number {
  const terms = extractQueryTerms(query);
  if (terms.length === 0) return 1;
  const content = normalizeForRanking(chunk.title, chunk.page_title, chunk.heading_path, chunk.text);
  return terms.filter((term) => content.includes(term)).length / terms.length;
}

function normalizeForRanking(...parts: Array<string | null | undefined>): string {
  return parts
    .filter((part): part is string => typeof part === "string")
    .join(" ")
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const RANKING_STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "for", "how", "in", "is", "of", "on", "or", "the", "to", "vs", "what", "when", "with"
]);

const CONTEXT_TRUNCATION_SUFFIX = "\n[truncated]";

function ignoreMissing(error: unknown): void {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}

// Keep annotation helpers from original
function getTextRef(annotation: Annotation): string | null {
  return annotation.type === "highlight"
    ? annotation.text_ref
    : annotation.type === "note" || annotation.type === "todo"
      ? (annotation.text_ref ?? null)
      : null;
}

function getNote(annotation: Annotation): string | null {
  return annotation.type === "highlight"
    ? (annotation.note ?? null)
    : annotation.type === "note" || annotation.type === "todo" || annotation.type === "summary"
      ? annotation.note
      : null;
}

function getColor(annotation: Annotation): string | null {
  return annotation.type === "highlight" || annotation.type === "note" ? (annotation.color ?? null) : null;
}

function getStatus(annotation: Annotation): string | null {
  return annotation.type === "todo" ? annotation.status : null;
}

function getLabel(annotation: Annotation): string | null {
  return annotation.type === "tag"
    ? annotation.label
    : annotation.type === "bookmark"
      ? (annotation.label ?? null)
      : null;
}

function getAiModel(annotation: Annotation): string | null {
  return annotation.type === "summary" ? annotation.ai_model : null;
}

function getSummaryLevel(_annotation: Annotation): string | null {
  return null;
}

function toBatchJobItem(row: BatchItemRow): BatchJobItem {
  return {
    itemId: row.item_id,
    jobId: row.job_id,
    collectionId: row.collection_id ?? undefined,
    url: row.url,
    normalizedUrl: row.normalized_url ?? undefined,
    source: row.source ?? undefined,
    titleHint: row.title_hint ?? undefined,
    state: row.state as BatchItemState,
    rawdocId: row.rawdoc_id ?? undefined,
    docId: row.doc_id ?? undefined,
    errorCode: row.error_code ?? undefined,
    errorMessage: row.error_message ?? undefined,
    attemptCount: row.attempt_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function storeFileIdentity(path: string): StoreFileIdentity {
  const stats = statSync(path, { bigint: true });
  return { dev: stats.dev, ino: stats.ino };
}

function sameStoreFile(left: StoreFileIdentity, right: StoreFileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function isRetryableDatabaseHandleError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { code?: string; errcode?: number; message?: string };
  return candidate.code === "SQLITE_READONLY" || candidate.code === "SQLITE_IOERR" ||
    candidate.errcode === 8 || candidate.errcode === 10 ||
    /readonly database|attempt to write a readonly database|disk I\/O error/i.test(candidate.message ?? "");
}

function withImmediateTransaction<T>(database: DatabaseSync, operation: () => T): T {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the original failure if SQLite never opened a transaction.
    }
    throw error;
  }
}
