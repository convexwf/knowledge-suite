import type {
  ReadingActivityEvent, ReadingActivityQuery, ReadingActivityResult, ReadingActivityStats
} from "@uknowledge/knowledge-schema";
import {
  Annotation,
  AnnotationContext,
  AnnotationDeleteAllResult,
  AnnotationDeleteResult,
  AnnotationItemListResult,
  AnnotationListResult,
  AnnotationSaveResult,
  ExtensionSettings,
  HealthResult,
  EpubImportResult,
  GitHubMarkdownImportResult,
  GitHubMarkdownRefreshResult,
  GitHubMarkdownRequest,
  GitHubMarkdownScanResult,
  GitHubMarkdownUpdateStatusResult,
  MarkdownImportResult,
  KnowledgeDocument,
  DocumentOutlineResult,
  KnowledgeCaptureRequestBody,
  KnowledgeCaptureSaveRequestBody,
  KnowledgeItem,
  KnowledgeDeleteByUrlResult,
  KnowledgeItemDeleteMode,
  KnowledgeItemDeleteResult,
  KnowledgeItemDetailResult,
  ReaderBootstrapResult,
  KnowledgeItemListResult,
  KnowledgeCategoryListResult,
  KnowledgeSearchResponse,
  ReadingProgressSnapshot,
  ReadingProgressUpdateResult,
  KnowledgeItemStatusResult,
  KnowledgeSourceType,
  PreviewResult,
  BatchCandidate,
  BatchDiscoverResult,
  BatchJobResult,
  CheckCollectionNameResult,
  CollectionSummary,
  CollectionDetail,
  StoreClearParsedResult,
  StoreClearResult,
  StoreMaintenanceScan,
  STORE_CLEAR_CONFIRMATION,
  STORE_CLEAR_PARSED_CONFIRMATION,
  TranslationBundleResponse
} from "./types.js";

/** Side-panel list item enriched with URL info derived from item identity. */
export interface ItemListItem extends KnowledgeItem {
  normalizedUrl: string;
  urlHash: string;
  state: "captured" | "parsed";
  hasRawdoc: true;
  hasDocument: boolean;
  captureSavedAt: string;
  captureUpdatedAt: string;
  parseUpdatedAt?: string;
  docId?: string;
  rawdocId?: string;
}

function normalizedUrlFromItem(item: KnowledgeItem & { normalizedUrl?: string }): string {
  if (item.normalizedUrl) return item.normalizedUrl;
  if (item.canonicalUrl) return item.canonicalUrl;
  if (item.originalUrl) return item.originalUrl;
  return item.itemId;
}

export interface KnowledgeApiClient {
  health(): Promise<HealthResult>;
  scanStore(): Promise<StoreMaintenanceScan>;
  clearStore(): Promise<StoreClearResult>;
  clearParsedResults(): Promise<StoreClearParsedResult>;
  status(url: string): Promise<KnowledgeItemStatusResult>;
  categories(): Promise<KnowledgeCategoryListResult>;
  list(limit?: number): Promise<{ items: ItemListItem[] }>;
  listItems(
    sourceType?: KnowledgeSourceType,
    limit?: number,
    filters?: { category?: string; tag?: string }
  ): Promise<KnowledgeItemListResult>;
  listReaderEntries(filters?: {
    sourceType?: KnowledgeSourceType | "collection";
    tag?: string;
    page?: number;
    pageSize?: number;
  }): Promise<{
    entries: Array<
      | { kind: "standalone"; item: KnowledgeItem }
      | { kind: "collection"; collection: CollectionSummary }
    >;
    page: number;
    pageSize: number;
    total: number;
  }>;
  readerListBootstrap(filters?: {
    sourceType?: KnowledgeSourceType | "collection";
    tag?: string;
    page?: number;
    pageSize?: number;
  }): Promise<{
    entries: Array<
      | { kind: "standalone"; item: KnowledgeItem }
      | { kind: "collection"; collection: CollectionSummary }
    >;
    page: number;
    pageSize: number;
    total: number;
    tags: Array<{ tag: string; count: number }>;
    categories: string[];
    defaultCategory: "default";
  }>;
  listTags(category?: string): Promise<{ tags: Array<{ tag: string; count: number }> }>;
  search(query: string, filters?: { limit?: number; category?: string }): Promise<KnowledgeSearchResponse>;
  item(itemId: string): Promise<KnowledgeItemDetailResult>;
  readerBootstrap(itemId: string, etag?: string, signal?: AbortSignal): Promise<ConditionalApiResponse<ReaderBootstrapResult>>;
  updateReadingProgress(itemId: string, sectionId: string | null, expectedRevision: number): Promise<ReadingProgressUpdateResult>;
  uploadReadingActivity(events: ReadingActivityEvent[]): Promise<{ results: ReadingActivityResult[] }>;
  readingActivityStats(query: ReadingActivityQuery, signal?: AbortSignal): Promise<ReadingActivityStats>;
  importEpub(body: {
    file: File;
    sourceUri?: string;
    titleHint?: string;
    tags?: string[];
    category?: string;
    metadataOpf?: File;
    cover?: File;
  }): Promise<EpubImportResult>;
  importMarkdown(body: {
    file: File;
    sourceUri?: string;
    relativePath?: string;
    tags?: string[];
    category?: string;
    assets?: Array<{ file: File; relativePath: string }>;
  }): Promise<MarkdownImportResult>;
  scanGitHubMarkdown(body: GitHubMarkdownRequest): Promise<GitHubMarkdownScanResult>;
  importGitHubMarkdown(body: GitHubMarkdownRequest): Promise<GitHubMarkdownImportResult>;
  reparseItem(itemId: string): Promise<EpubImportResult | MarkdownImportResult>;
  refreshItem(itemId: string): Promise<GitHubMarkdownRefreshResult>;
  checkItemUpdateStatus(itemId: string): Promise<GitHubMarkdownUpdateStatusResult>;
  deleteItem(itemId: string, mode?: KnowledgeItemDeleteMode): Promise<KnowledgeItemDeleteResult>;
  document(docId: string): Promise<KnowledgeDocument>;
  documentOutline(docId: string): Promise<DocumentOutlineResult>;
  documentMarkdown(docId: string): Promise<string>;
  assetBlob(assetId: string): Promise<Blob>;
  assetBlobUrl(assetId: string): Promise<string>;
  githubAssetBlobUrl(sourceUrl: string): Promise<string>;
  deleteByUrl(url: string, mode?: KnowledgeItemDeleteMode): Promise<KnowledgeDeleteByUrlResult>;
  reparseByUrl(url: string): Promise<PreviewResult>;
  preview(body: KnowledgeCaptureRequestBody): Promise<PreviewResult>;
  save(body: KnowledgeCaptureSaveRequestBody): Promise<PreviewResult>;
  discoverBatch(pageUrl: string, candidates: BatchCandidate[]): Promise<BatchDiscoverResult>;
  createBatchJob(body: {
    sourcePageUrl: string;
    collection: {
      title: string;
      rootUrl: string;
      strategy: "create" | "update";
      collectionId?: string;
    };
    items: Array<{
      url: string;
      titleHint?: string;
      source?: string;
      order?: number;
      depth?: number;
    }>;
    options?: {
      skipExisting?: boolean;
      maxConcurrency?: number;
    };
  }): Promise<BatchJobResult>;
  batchJob(jobId: string): Promise<BatchJobResult>;
  cancelBatchJob(jobId: string): Promise<{ cancelled: boolean }>;
  retryBatchJob(jobId: string): Promise<BatchJobResult & { retryCount?: number }>;
  checkCollectionName(title: string): Promise<CheckCollectionNameResult>;
  listCollections(limit?: number): Promise<{ collections: CollectionSummary[] }>;
  collection(collectionId: string): Promise<CollectionDetail>;
  deleteCollection(collectionId: string): Promise<{ deleted: boolean; collectionId: string }>;
  collectionNavigation(collectionId: string, itemId: string): Promise<{
    previous: { itemId: string; title?: string; normalizedUrl?: string } | null;
    next: { itemId: string; title?: string; normalizedUrl?: string } | null;
  }>;
  itemAnnotations(itemId: string, signal?: AbortSignal): Promise<AnnotationListResult>;
  annotationContext(itemId: string, annotationId: string, docId: string, signal?: AbortSignal): Promise<AnnotationContext>;
  saveItemAnnotation(itemId: string, annotation: Annotation, expectedUpdatedAt?: string): Promise<AnnotationSaveResult>;
  deleteItemAnnotation(itemId: string, annotationId: string, expectedUpdatedAt?: string): Promise<AnnotationDeleteResult>;
  deleteAnnotationsForItem(itemId: string): Promise<AnnotationDeleteAllResult>;
  listAnnotationItems(signal?: AbortSignal): Promise<AnnotationItemListResult>;
  itemTranslations(
    itemId: string,
    targetLang: string,
    etag?: string,
    signal?: AbortSignal
  ): Promise<ConditionalApiResponse<TranslationBundleResponse>>;
  deleteItemTranslation(itemId: string, targetLang: string): Promise<{ deleted: boolean }>;
}

export interface ConditionalApiResponse<T> {
  notModified: boolean;
  data?: T;
  etag?: string;
}

export function createKnowledgeApiClient(settings: ExtensionSettings, category = "default"): KnowledgeApiClient {
  const baseUrl = settings.serverUrl.replace(/\/+$/, "");
  const options = {
    timeoutMs: settings.requestTimeoutMs,
    category
  };

  return {
    uploadReadingActivity: (events) => request(
      baseUrl, settings.token, "POST", "/api/reading-activity/events",
      { schemaVersion: 1, events }, { timeoutMs: settings.requestTimeoutMs }
    ),
    readingActivityStats: ({ from, to, timeZone, bucket, offset, limit, category }, signal) => {
      const params = new URLSearchParams({
        from: String(from), to: String(to), timeZone, bucket, offset: String(offset), limit: String(limit)
      });
      if (category) params.set("category", category);
      return request(baseUrl, settings.token, "GET", `/api/reading-activity/stats?${params}`, undefined, {
        timeoutMs: settings.requestTimeoutMs, signal
      });
    },
    health: () => request<HealthResult>(baseUrl, settings.token, "GET", "/api/health", undefined, options),
    scanStore: () => request<StoreMaintenanceScan>(
      baseUrl,
      settings.token,
      "GET",
      "/api/store/scan",
      undefined,
      options
    ),
    clearStore: () => request<StoreClearResult>(
      baseUrl,
      settings.token,
      "POST",
      "/api/store/clear",
      {
        confirm: true,
        confirmation: STORE_CLEAR_CONFIRMATION
      },
      options
    ),
    clearParsedResults: () => request<StoreClearParsedResult>(
      baseUrl,
      settings.token,
      "POST",
      "/api/store/clear-parsed",
      {
        confirm: true,
        confirmation: STORE_CLEAR_PARSED_CONFIRMATION
      },
      options
    ),
    status: (url) => request<KnowledgeItemStatusResult>(
      baseUrl,
      settings.token,
      "GET",
      `/api/ingest/status?url=${encodeURIComponent(url)}`,
      undefined,
      options
    ),
    categories: () => request<KnowledgeCategoryListResult>(
      baseUrl,
      settings.token,
      "GET",
      "/api/categories",
      undefined,
      options
    ),
    list: (limit = settings.savedListLimit) => {
      const params = new URLSearchParams();
      if (limit > 0) params.set("limit", String(limit));
      return request<{ items: (KnowledgeItem & { normalizedUrl?: string })[] }>(
        baseUrl,
        settings.token,
        "GET",
        `/api/items?${params.toString()}`,
        undefined,
        options
      ).then((res) => ({
        items: res.items.map((item) => ({
          ...item,
          normalizedUrl: item.normalizedUrl || normalizedUrlFromItem(item),
          urlHash: item.identityHash,
          state: item.state === "captured" ? "captured" as const : "parsed" as const,
          hasRawdoc: true as const,
          hasDocument: Boolean(item.activeDocId),
          captureSavedAt: item.createdAt,
          captureUpdatedAt: item.updatedAt,
          parseUpdatedAt: item.parsedAt,
          docId: item.activeDocId,
          rawdocId: item.activeRawdocId
        }))
      }));
    },
    listItems: (sourceType, limit = settings.savedListLimit, filters = {}) => {
      const params = new URLSearchParams();
      if (sourceType) {
        params.set("sourceType", sourceType);
      }
      if (filters.category) {
        params.set("category", filters.category);
      }
      if (filters.tag) {
        params.set("tag", filters.tag);
      }
      params.set("limit", String(limit));
      return request<KnowledgeItemListResult>(
        baseUrl,
        settings.token,
        "GET",
        `/api/items?${params.toString()}`,
        undefined,
        options
      );
    },
    listReaderEntries: (filters = {}) => {
      const params = new URLSearchParams();
      if (filters.sourceType) params.set("sourceType", filters.sourceType);
      if (filters.tag) params.set("tag", filters.tag);
      if (filters.page != null) params.set("page", String(filters.page));
      if (filters.pageSize != null) params.set("pageSize", String(filters.pageSize));
      return request<{
        entries: Array<
          | { kind: "standalone"; item: KnowledgeItem }
          | { kind: "collection"; collection: CollectionSummary }
        >;
        page: number;
        pageSize: number;
        total: number;
      }>(
        baseUrl,
        settings.token,
        "GET",
        `/api/reader-list?${params.toString()}`,
        undefined,
        options
      );
    },
    readerListBootstrap: (filters = {}) => {
      const params = new URLSearchParams();
      if (filters.sourceType) params.set("sourceType", filters.sourceType);
      if (filters.tag) params.set("tag", filters.tag);
      if (filters.page != null) params.set("page", String(filters.page));
      if (filters.pageSize != null) params.set("pageSize", String(filters.pageSize));
      return request<{
        entries: Array<
          | { kind: "standalone"; item: KnowledgeItem }
          | { kind: "collection"; collection: CollectionSummary }
        >;
        page: number;
        pageSize: number;
        total: number;
        tags: Array<{ tag: string; count: number }>;
        categories: string[];
        defaultCategory: "default";
      }>(baseUrl, settings.token, "GET", `/api/reader-list/bootstrap?${params.toString()}`, undefined, options);
    },
    listTags: (category) => {
      const params = new URLSearchParams();
      if (category) params.set("category", category);
      return request<{ tags: Array<{ tag: string; count: number }> }>(
        baseUrl,
        settings.token,
        "GET",
        `/api/tags?${params.toString()}`,
        undefined,
        options
      );
    },
    search: (query, filters = {}) => {
      const params = new URLSearchParams({ q: query });
      if (filters.limit != null) params.set("limit", String(filters.limit));
      if (filters.category) params.set("category", filters.category);
      return request<KnowledgeSearchResponse>(
        baseUrl,
        settings.token,
        "GET",
        `/api/search?${params.toString()}`,
        undefined,
        options
      );
    },
    item: (itemId) => request<KnowledgeItemDetailResult>(
      baseUrl,
      settings.token,
      "GET",
      `/api/items/${encodeURIComponent(itemId)}`,
      undefined,
      options
    ),
    readerBootstrap: (itemId, etag, signal) => requestConditionalJson<ReaderBootstrapResult>(
      baseUrl,
      settings.token,
      `/api/reader/${encodeURIComponent(itemId)}/bootstrap`,
      etag,
      { ...options, signal }
    ),
    updateReadingProgress: (itemId, sectionId, expectedRevision) => request<ReadingProgressUpdateResult>(
      baseUrl,
      settings.token,
      "PUT",
      `/api/items/${encodeURIComponent(itemId)}/reading-progress`,
      { section_id: sectionId, expected_revision: expectedRevision },
      options
    ),
    importEpub: (body) => {
      const form = new FormData();
      form.append("file", body.file, body.file.name);
      form.append("sourceUri", body.sourceUri?.trim() || body.file.name);
      if (body.titleHint?.trim()) {
        form.append("titleHint", body.titleHint.trim());
      }
      if (body.tags?.length) {
        form.append("tags", body.tags.join(","));
      }
      if (body.category) form.append("category", body.category);
      if (body.metadataOpf) {
        form.append("metadataOpf", body.metadataOpf, body.metadataOpf.name);
      }
      if (body.cover) {
        form.append("cover", body.cover, body.cover.name);
      }
      return requestForm<EpubImportResult>(baseUrl, settings.token, "/api/import/epub", form, options);
    },
    importMarkdown: (body) => {
      const form = new FormData();
      form.append("file", body.file, body.file.name);
      form.append("sourceUri", body.sourceUri?.trim() || body.file.name);
      if (body.relativePath?.trim()) {
        form.append("relativePath", body.relativePath.trim());
      }
      if (body.tags?.length) {
        form.append("tags", body.tags.join(","));
      }
      if (body.category) form.append("category", body.category);
      for (const asset of body.assets ?? []) {
        form.append("assetPath", asset.relativePath);
        form.append("asset", asset.file, asset.relativePath);
      }
      return requestForm<MarkdownImportResult>(baseUrl, settings.token, "/api/import/markdown", form, options);
    },
    scanGitHubMarkdown: (body) => request<GitHubMarkdownScanResult>(
      baseUrl,
      settings.token,
      "POST",
      "/api/import/github/markdown/scan",
      body,
      options
    ),
    importGitHubMarkdown: (body) => request<GitHubMarkdownImportResult>(
      baseUrl,
      settings.token,
      "POST",
      "/api/import/github/markdown",
      body,
      options
    ),
    reparseItem: (itemId) => request<EpubImportResult | MarkdownImportResult>(
      baseUrl,
      settings.token,
      "POST",
      `/api/items/${encodeURIComponent(itemId)}/reparse`,
      {},
      options
    ),
    refreshItem: (itemId) => request<GitHubMarkdownRefreshResult>(
      baseUrl,
      settings.token,
      "POST",
      `/api/items/${encodeURIComponent(itemId)}/refresh`,
      {},
      options
    ),
    checkItemUpdateStatus: (itemId) => request<GitHubMarkdownUpdateStatusResult>(
      baseUrl,
      settings.token,
      "GET",
      `/api/items/${encodeURIComponent(itemId)}/update-status`,
      undefined,
      options
    ),
    deleteItem: (itemId, mode = "remove") => request<KnowledgeItemDeleteResult>(
      baseUrl,
      settings.token,
      "DELETE",
      `/api/items/${encodeURIComponent(itemId)}?mode=${encodeURIComponent(mode)}`,
      undefined,
      options
    ),
    document: (docId) => request<KnowledgeDocument>(
      baseUrl,
      settings.token,
      "GET",
      `/api/documents/${encodeURIComponent(docId)}`,
      undefined,
      options
    ),
    documentOutline: (docId) => request<DocumentOutlineResult>(
      baseUrl,
      settings.token,
      "GET",
      `/api/documents/${encodeURIComponent(docId)}/outline`,
      undefined,
      options
    ),
    documentMarkdown: (docId) => requestText(
      baseUrl,
      settings.token,
      `/api/documents/${encodeURIComponent(docId)}/markdown`,
      options
    ),
    assetBlob: (assetId) => requestBlob(
      baseUrl,
      settings.token,
      `/api/assets/${encodeURIComponent(assetId)}`,
      options
    ),
    assetBlobUrl: async (assetId) => {
      const blob = await requestBlob(baseUrl, settings.token, `/api/assets/${encodeURIComponent(assetId)}`, options);
      return URL.createObjectURL(blob);
    },
    githubAssetBlobUrl: async (sourceUrl) => {
      const blob = await requestBlob(baseUrl, settings.token, sourceUrl, options);
      return URL.createObjectURL(blob);
    },
    deleteByUrl: (url, mode = "remove") => request<KnowledgeDeleteByUrlResult>(
      baseUrl,
      settings.token,
      "GET",
      `/api/ingest/status?url=${encodeURIComponent(url)}`,
      undefined,
      options
    ).then(async (before) => {
      const result = await request<KnowledgeItemDeleteResult>(
        baseUrl,
        settings.token,
        "DELETE",
        `/api/ingest?url=${encodeURIComponent(url)}&mode=${encodeURIComponent(mode)}`,
        undefined,
        options
      );
      return {
        ...before,
        deleted: result.deleted,
        mode,
        previousState: result.previousState,
        currentState: result.currentState,
        state: result.currentState,
        removedDocId: result.removedDocId,
        removedRawdocId: result.removedRawdocId,
        deletedFiles: result.deletedFiles
      };
    }),
    reparseByUrl: (url) => request<PreviewResult>(baseUrl, settings.token, "POST", "/api/ingest/reparse", { url }, options),
    preview: (body) => request<PreviewResult>(baseUrl, settings.token, "POST", "/api/ingest/preview", body, options),
    save: (body) => request<PreviewResult>(baseUrl, settings.token, "POST", "/api/ingest/save", {
      ...body,
      overwrite: true
    }, options),
    discoverBatch: (pageUrl, candidates) => request<BatchDiscoverResult>(
      baseUrl,
      settings.token,
      "POST",
      "/api/batch/discover",
      {
        pageUrl,
        candidates,
        scope: {
          sameOrigin: true,
          pathPrefix: defaultPathPrefix(pageUrl),
          maxItems: 50
        }
      },
      options
    ),
    createBatchJob: (body) => request<BatchJobResult>(
      baseUrl,
      settings.token,
      "POST",
      "/api/batch/jobs",
      {
        mode: "server_fetch",
        options: {
          skipExisting: true,
          maxConcurrency: 3,
          ...body.options
        },
        ...body
      },
      options
    ),
    batchJob: (jobId) => request<BatchJobResult>(
      baseUrl,
      settings.token,
      "GET",
      `/api/batch/jobs/${encodeURIComponent(jobId)}`,
      undefined,
      options
    ),
    cancelBatchJob: (jobId) => request<{ cancelled: boolean }>(
      baseUrl,
      settings.token,
      "POST",
      `/api/batch/jobs/${encodeURIComponent(jobId)}/cancel`,
      {},
      options
    ),
    retryBatchJob: (jobId) => request<BatchJobResult & { retryCount?: number }>(
      baseUrl,
      settings.token,
      "POST",
      `/api/batch/jobs/${encodeURIComponent(jobId)}/retry`,
      {},
      options
    ),
    checkCollectionName: (title) => request<CheckCollectionNameResult>(
      baseUrl,
      settings.token,
      "GET",
      `/api/collections/check-name?title=${encodeURIComponent(title)}`,
      undefined,
      options
    ),
    listCollections: (limit) => request<{ collections: CollectionSummary[] }>(
      baseUrl,
      settings.token,
      "GET",
      limit ? `/api/collections?limit=${encodeURIComponent(String(limit))}` : "/api/collections",
      undefined,
      options
    ),
    collection: (collectionId) => request<CollectionDetail>(
      baseUrl,
      settings.token,
      "GET",
      `/api/collections/${encodeURIComponent(collectionId)}`,
      undefined,
      options
    ),
    deleteCollection: (collectionId) => request<{ deleted: boolean; collectionId: string }>(
      baseUrl,
      settings.token,
      "DELETE",
      `/api/collections/${encodeURIComponent(collectionId)}`,
      undefined,
      options
    ),
    collectionNavigation: (collectionId, itemId) => request<{
      previous: { itemId: string; title?: string; normalizedUrl?: string } | null;
      next: { itemId: string; title?: string; normalizedUrl?: string } | null;
    }>(
      baseUrl,
      settings.token,
      "GET",
      `/api/collections/${encodeURIComponent(collectionId)}/navigation?itemId=${encodeURIComponent(itemId)}`,
      undefined,
      options
    ),
    itemAnnotations: (itemId, signal) => request<AnnotationListResult>(
      baseUrl,
      settings.token,
      "GET",
      `/api/items/${encodeURIComponent(itemId)}/annotations`,
      undefined,
      { ...options, signal }
    ),
    annotationContext: (itemId, annotationId, docId, signal) => request<AnnotationContext>(
      baseUrl,
      settings.token,
      "GET",
      `/api/items/${encodeURIComponent(itemId)}/annotations/${encodeURIComponent(annotationId)}/context?${new URLSearchParams({ docId })}`,
      undefined,
      { ...options, signal }
    ),
    saveItemAnnotation: (itemId, annotation, expectedUpdatedAt) => request<AnnotationSaveResult>(
      baseUrl,
      settings.token,
      "POST",
      `/api/items/${encodeURIComponent(itemId)}/annotations`,
      // Older snapshots expose unset optional SQLite columns as null.
      Object.fromEntries(Object.entries(annotation).filter(([, value]) => value !== null)),
      { ...options, expectedUpdatedAt }
    ),
    deleteItemAnnotation: (itemId, annotationId, expectedUpdatedAt) => request<AnnotationDeleteResult>(
      baseUrl,
      settings.token,
      "DELETE",
      `/api/items/${encodeURIComponent(itemId)}/annotations/${encodeURIComponent(annotationId)}`,
      undefined,
      { ...options, expectedUpdatedAt }
    ),
    deleteAnnotationsForItem: (itemId) => request<AnnotationDeleteAllResult>(
      baseUrl,
      settings.token,
      "DELETE",
      `/api/items/${encodeURIComponent(itemId)}/annotations`,
      undefined,
      options
    ),
    listAnnotationItems: (signal) => request<AnnotationItemListResult>(
      baseUrl,
      settings.token,
      "GET",
      "/api/annotations",
      undefined,
      { ...options, signal }
    ),
    itemTranslations: (itemId, targetLang, etag, signal) => requestConditionalJson<TranslationBundleResponse>(
      baseUrl,
      settings.token,
      `/api/items/${encodeURIComponent(itemId)}/translations?target_lang=${encodeURIComponent(targetLang)}`,
      etag,
      { ...options, signal }
    ),
    deleteItemTranslation: (itemId, targetLang) => request<{ deleted: boolean }>(
      baseUrl,
      settings.token,
      "DELETE",
      `/api/items/${encodeURIComponent(itemId)}/translations?target_lang=${encodeURIComponent(targetLang)}`,
      undefined,
      options
    ),
  };
}

function requestSignal(options?: { timeoutMs: number; signal?: AbortSignal }): AbortSignal {
  const timeout = AbortSignal.timeout(options?.timeoutMs ?? 15000);
  return options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
}

async function requestConditionalJson<T>(
  baseUrl: string,
  token: string,
  path: string,
  etag?: string,
  options?: { timeoutMs: number; signal?: AbortSignal; category?: string }
): Promise<ConditionalApiResponse<T>> {
  const signal = requestSignal(options);
  let response: Response;
  try {
    response = await fetch(`${baseUrl}${categoryScopedPath(path, options?.category)}`, {
      method: "GET",
      cache: "no-store",
      headers: {
        authorization: `Bearer ${token}`,
        ...(etag ? { "if-none-match": etag } : {})
      },
      signal
    });
  } catch (error) {
    if (signal.reason?.name === "TimeoutError") {
      throw new Error(`Request timed out after ${options?.timeoutMs ?? 15000}ms`);
    }
    throw error;
  }

  if (response.status === 304) {
    return { notModified: true, etag: response.headers.get("etag") ?? etag };
  }
  if (!response.ok) {
    const responseText = await response.text();
    throw new Error(`${response.status} ${response.statusText}: ${responseText}`);
  }
  return {
    notModified: false,
    data: await response.json() as T,
    etag: response.headers.get("etag") ?? undefined
  };
}

async function request<T>(
  baseUrl: string,
  token: string,
  method: "DELETE" | "GET" | "POST" | "PUT",
  path: string,
  body?: unknown,
  options?: { timeoutMs: number; signal?: AbortSignal; category?: string; expectedUpdatedAt?: string }
): Promise<T> {
  const signal = requestSignal(options);
  let response: Response;
  try {
    response = await fetch(`${baseUrl}${categoryScopedPath(path, options?.category)}`, {
      method,
      headers: {
        ...(options?.expectedUpdatedAt ? { "if-match": JSON.stringify(options.expectedUpdatedAt) } : {}),
        ...(body ? { "content-type": "application/json" } : {}),
        authorization: `Bearer ${token}`
      },
      body: body ? JSON.stringify(body) : undefined,
      signal
    });
  } catch (error) {
    if (signal.reason?.name === "TimeoutError") {
      throw new Error(`Request timed out after ${options?.timeoutMs ?? 15000}ms`);
    }
    throw error;
  }

  if (!response.ok) {
    const responseText = await response.text();
    if (response.status === 409) {
      try {
        const body = JSON.parse(responseText) as {
          error?: string;
          currentProgress?: ReadingProgressSnapshot | null;
        };
        if (body.error === "reading_progress_conflict") {
          throw new ReadingProgressConflictError(body.currentProgress ?? null);
        }
      } catch (error) {
        if (error instanceof ReadingProgressConflictError) throw error;
      }
    }
    throw new ApiRequestError(response.status, response.statusText, responseText);
  }

  return response.json() as Promise<T>;
}

export class ApiRequestError extends Error {
  constructor(readonly status: number, statusText: string, responseText: string) {
    super(`${status} ${statusText}: ${responseText}`);
  }
}

export class ReadingProgressConflictError extends Error {
  constructor(readonly currentProgress: ReadingProgressSnapshot | null) {
    super("Reading progress changed on the server.");
    this.name = "ReadingProgressConflictError";
  }
}

async function requestText(
  baseUrl: string,
  token: string,
  path: string,
  options?: { timeoutMs: number; category?: string }
): Promise<string> {
  const response = await fetchWithTimeout(baseUrl, token, "GET", path, undefined, options);
  return response.text();
}

async function requestBlob(
  baseUrl: string,
  token: string,
  path: string,
  options?: { timeoutMs: number; category?: string }
): Promise<Blob> {
  const response = await fetchWithTimeout(baseUrl, token, "GET", path, undefined, options);
  return response.blob();
}

async function requestForm<T>(
  baseUrl: string,
  token: string,
  path: string,
  body: FormData,
  options?: { timeoutMs: number; category?: string }
): Promise<T> {
  const response = await fetchWithTimeout(baseUrl, token, "POST", path, body, options);
  return response.json() as Promise<T>;
}

async function fetchWithTimeout(
  baseUrl: string,
  token: string,
  method: "DELETE" | "GET" | "POST",
  path: string,
  body?: BodyInit,
  options?: { timeoutMs: number; category?: string }
): Promise<Response> {
  const abortController = new AbortController();
  const timeout = globalThis.setTimeout(() => abortController.abort(), options?.timeoutMs ?? 15000);
  let response: Response;
  try {
    response = await fetch(`${baseUrl}${categoryScopedPath(path, options?.category)}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`
      },
      body,
      signal: abortController.signal
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new Error(`Request timed out after ${options?.timeoutMs ?? 15000}ms`);
    }
    throw error;
  } finally {
    globalThis.clearTimeout(timeout);
  }

  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText}: ${await response.text()}`);
  }

  return response;
}

function categoryScopedPath(path: string, category?: string): string {
  if (!category || !path.startsWith("/api/")) return path;
  if (path === "/api/health" || path === "/api/categories" || path.startsWith("/api/import/") ||
      path === "/api/ingest/preview" || path === "/api/ingest/save" || path === "/api/capture") {
    return path;
  }
  const url = new URL(path, "https://knowledge.invalid");
  if (!url.searchParams.has("category")) url.searchParams.set("category", category);
  return `${url.pathname}${url.search}${url.hash}`;
}

function defaultPathPrefix(pageUrl: string): string {
  const url = new URL(pageUrl);
  const pathname = url.pathname.endsWith("/") ? url.pathname : url.pathname.slice(0, url.pathname.lastIndexOf("/") + 1);
  return pathname || "/";
}
