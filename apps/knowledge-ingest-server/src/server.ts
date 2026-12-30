import { createCodePreview, PreviewError } from "./code-preview.js";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import fastify, { type FastifyReply } from "fastify";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  AnnotationSchema,
  BatchDiscoverRequestSchema,
  BatchJobCreateRequestSchema,
  CollectionPageSaveRequestSchema,
  BatchJobItem,
  GitHubMarkdownImportResponse,
  GitHubMarkdownRefreshResponse,
  GitHubMarkdownScanResponse,
  KnowledgeCapturePreviewRequestSchema,
  KnowledgeCapturePreviewRequest,
  KnowledgeCaptureReparseRequestSchema,
  KnowledgeCaptureSaveRequestSchema,
  KnowledgeCaptureSaveRequest,
  KnowledgeCollectionTargetSchema,
  KnowledgeDocument,
  KnowledgeItem,
  MarkdownImportResponse,
  normalizeUrlForKnowledge,
  RawDoc,
  EpubImportResponse,
  GitHubMarkdownUpdateStatusResponse,
  KnowledgeItemReadingProgressRequestSchema,
  StoreClearParsedRequestSchema,
  StoreClearRequestSchema,
  StructuredImportRequest,
  StructuredImportRequestSchema,
  TranslationBundleResponse,
  TranslationUnitsRequestSchema,
  urlHash
} from "@uknowledge/knowledge-schema";
import { CaptureAgentHub } from "./capture-agent.js";
import { ChangeEvents } from "./change-events.js";
import { createEmbedder } from "./embeddings/index.js";
import { createChatProvider, isLocalBaseUrl, type ChatProvider } from "./ai/provider/index.js";
import { TranslationService, TranslationProviderUnavailableError, TranslationRequestError } from "./ai-translation/index.js";
import { loadConfig, ServerConfig } from "./config.js";
import { parseEpub, type CalibreMetadata, type PandocRunner, type TocEntry } from "./epub.js";
import { GitHubClient, GitHubClientError } from "./github-client.js";
import {
  fetchGitHubMarkdown,
  githubBlobUrl,
  githubItemId,
  githubRemoteAssetsForItem,
  githubSourceKey,
  parseGitHubMarkdownRequest,
  type GitHubMarkdownDocument,
  type GitHubMarkdownFetchOptions,
  type GitHubMarkdownFetchResult,
  type GitHubMarkdownRequest
} from "./github-markdown-import.js";
import { ResolvedInput, resolveKnowledgeCaptureInput } from "./input.js";
import { documentToMarkdown } from "./markdown.js";
import { parseMarkdown, type MarkdownAssetInput } from "./markdown-import.js";
import { parsePage, type ParsedPage } from "./parser.js";
import { buildPackageManifest, PACKAGE_SCHEMA_VERSION, sha256Buffer, sha256Text } from "./package.js";
import { AnnotationConflictError, guessContentType, InvalidOutlineError, type KnowledgeStore } from "./store.js";
import { CategoryItemConflictError, CategoryStoreRegistry } from "./category-store.js";
import { RemoteSuiteClient } from "./sync/remote.js";
import { DailySyncScheduler, SyncBusyError, SyncRunner } from "./sync/runner.js";
import { buildZipArchive } from "./zip.js";
import { buildAnnotationContext } from "./annotation-context.js";

function matchesEtag(header: string | string[] | undefined, etag: string): boolean {
  const value = Array.isArray(header) ? header.join(",") : header;
  if (!value) return false;
  const unquoted = etag.replace(/^W\//, "").replace(/^"|"$/g, "");
  return value
    .split(",")
    .map((entry) => entry.trim())
    .some((entry) =>
      entry === etag ||
      entry === `W/${etag}` ||
      entry === "*" ||
      entry.replace(/^W\//, "").replace(/^"|"$/g, "") === unquoted
    );
}

type RuntimeServerConfig = Omit<ServerConfig, "maxImportBytes" | "categories"> & {
  maxImportBytes?: number;
  categories?: string[];
  epubPandocRunner?: PandocRunner;
  /** Test seam: replaces the configured chat/translation provider. */
  chatProvider?: ChatProvider;
};

export async function buildServer(config: RuntimeServerConfig = loadConfig()) {
  const maxImportBytes = config.maxImportBytes ?? 100 * 1024 * 1024;
  const categories = config.categories ?? ["default", "bot"];
  const effectiveConfig: ServerConfig = { ...config, maxImportBytes, categories };
  const codePreview = createCodePreview(config.token);
  const githubClient = new GitHubClient({
    apiUrl: config.githubApiUrl ?? "https://api.github.com",
    token: config.githubToken,
    timeoutMs: config.fetchTimeoutMs
  });
  const githubLimits = {
    maxFiles: config.maxGithubFiles ?? 100,
    maxMarkdownBytes: config.maxGithubMarkdownBytes ?? 5 * 1024 * 1024,
    maxAssetReferences: config.maxGithubAssetReferences ?? 500,
    maxAssetBytes: config.maxGithubAssetBytes ?? 20 * 1024 * 1024
  };
  const app = fastify({
    logger: true,
    bodyLimit: Math.max(config.maxHtmlBytes, maxImportBytes)
  });
  app.register(websocket);
  const captureHub = new CaptureAgentHub();
  const changeEvents = new ChangeEvents();
  const embedder = createEmbedder(config.embeddings);
  const requestedSearch = config.search ?? "fts";
  const effectiveSearch = requestedSearch === "hybrid" && !embedder ? "fts" : requestedSearch;
  const chatConfig = config.chat;
  const translationConfig = config.translation;
  const aiEnabled = chatConfig?.enabled === true;
  const translationEnabled = Boolean(translationConfig) && translationConfig?.enabled !== false;
  let chatProvider: ChatProvider | undefined;
  let translationService: TranslationService | undefined;
  if (translationEnabled && translationConfig) {
    if (aiEnabled) {
      chatProvider = config.chatProvider ?? createChatProvider({
        provider: chatConfig!.provider,
        baseUrl: chatConfig!.baseUrl,
        model: translationConfig.model,
        apiKey: chatConfig!.apiKey,
        temperature: chatConfig!.temperature,
        timeoutMs: chatConfig!.timeoutMs,
        allowRemote: chatConfig!.allowRemote,
      });
    }
    translationService = new TranslationService({
      provider: chatProvider,
      config: translationConfig,
      onUnitsChanged: (docId, targetLang) =>
        changeEvents.publish(stores.currentCategory, { topic: "translations", docId, targetLang }),
    });
  }
  let shuttingDown = false;
  const stores = new CategoryStoreRegistry(config.storeRoot, {
    search: effectiveSearch,
    embedder,
    categories,
    onChange: (category, change) => changeEvents.publish(category, change),
    onStoreInitialized: (_category, initializedStore) => {
      if (effectiveSearch !== "hybrid") return;
      setImmediate(() => {
        if (shuttingDown) return;
        void initializedStore.indexPendingEmbeddings()
          .then((result) => {
            if (result.embedded > 0) {
              app.log.info({ ...result, model: embedder?.model }, "embeddings indexed after first store access");
            }
          })
          .catch((error) => app.log.warn({ err: error }, "deferred embedding index failed"));
      });
    }
  });
  const store = stores.store;
  if (requestedSearch === "hybrid" && !embedder) {
    app.log.warn("KNOWLEDGE_SEARCH=hybrid requires KNOWLEDGE_EMBEDDINGS=ollama; falling back to fts");
  }
  const activeBatchRuns = new Set<Promise<void>>();
  const githubFetchCache = new Map<string, {
    expiresAt: number;
    promise: Promise<GitHubMarkdownFetchResult>;
  }>();
  const loadGitHubMarkdown = async (
    input: GitHubMarkdownRequest,
    options: GitHubMarkdownFetchOptions = {},
    useCache = true
  ): Promise<GitHubMarkdownFetchResult> => {
    if (!useCache) {
      return fetchGitHubMarkdown(githubClient, input, githubLimits, options);
    }
    const now = Date.now();
    for (const [key, entry] of githubFetchCache) {
      if (entry.expiresAt <= now) githubFetchCache.delete(key);
    }
    const key = `${input.owner}\u0000${input.repo}\u0000${input.ref}\u0000${input.path}`;
    const cached = githubFetchCache.get(key);
    if (cached && cached.expiresAt > now) return cached.promise;
    const promise = fetchGitHubMarkdown(githubClient, input, githubLimits, options);
    githubFetchCache.set(key, { expiresAt: now + 30_000, promise });
    try {
      return await promise;
    } catch (error) {
      if (githubFetchCache.get(key)?.promise === promise) githubFetchCache.delete(key);
      throw error;
    }
  };
  let syncScheduler: DailySyncScheduler | undefined;
  let syncRunner: SyncRunner | undefined;
  if (config.sync?.enabled && config.sync.sourceUrl && config.sync.sourceToken) {
    const syncClient = new RemoteSuiteClient({
      baseUrl: config.sync.sourceUrl,
      token: config.sync.sourceToken,
      timeoutMs: config.sync.timeoutMs
    });
    syncRunner = new SyncRunner(store, syncClient, {
      categories,
      withCategory: (category, operation) => stores.withCategory(category, operation)
    });
    syncScheduler = new DailySyncScheduler(
      config.sync.at,
      syncRunner,
      (error) => app.log.error({ err: error }, "scheduled knowledge sync failed")
    );
    syncScheduler.start();
    app.log.info({ at: config.sync.at }, "knowledge store sync enabled");
  } else if (config.sync && !config.sync.enabled) {
    app.log.warn("knowledge sync is disabled: source URL and token are both required");
  }

  app.addContentTypeParser([
    "application/epub+zip",
    "application/octet-stream"
  ], { parseAs: "buffer", bodyLimit: maxImportBytes }, (_request, body, done) => {
    done(null, body);
  });

  app.addContentTypeParser(/^multipart\/form-data/i, { parseAs: "buffer", bodyLimit: maxImportBytes }, (_request, body, done) => {
    done(null, body);
  });

  app.addHook("onClose", async () => {
    shuttingDown = true;
    syncScheduler?.stop();
    await Promise.allSettled([...activeBatchRuns]);
    await stores.close();
  });

  await app.register(cors, {
    origin: (origin, callback) => {
      callback(null, isAllowedCorsOrigin(origin));
    }
  });

  app.setErrorHandler(async (error, _request, reply) => {
    if (error instanceof AnnotationConflictError) {
      return reply.code(412).send({ error: "annotation_conflict", message: error.message });
    }
    if (error instanceof CategoryItemConflictError) {
      await reply.code(error.statusCode).send({
        error: error.code,
        itemId: error.itemId,
        existingCategory: error.existingCategory,
        requestedCategory: error.requestedCategory,
        message: error.message
      });
      return;
    }
    if (error instanceof GitHubClientError) {
      await reply.code(error.statusCode).send({
        error: error.code,
        message: githubErrorMessage(error.code)
      });
      return;
    }
    if (isBodyTooLargeError(error)) {
      await reply.code(413).send({
        error: "payload_too_large",
        message: `Current HTML upload is too large for direct browser transfer. The server limit is ${formatBytes(
          config.maxHtmlBytes
        )}. Switch the extension to Server Fetch mode for this page, or increase KNOWLEDGE_MAX_HTML_BYTES if the fetched HTML is also larger than this limit.`
      });
      return;
    }

    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof InvalidOutlineError) {
      await reply.code(422).send({ error: "invalid_outline", message });
      return;
    }
    const statusCode = isClientInputError(message) ? 400 : 500;
    await reply.code(statusCode).send({
      error: statusCode === 400 ? "bad_request" : "internal_error",
      message
    });
  });

  app.addHook("preHandler", (request, reply, done) => {
    const path = request.url.split("?")[0];
    if (path === "/api/health" || path === "/agent") {
      done();
      return;
    }

    const token = request.headers.authorization?.replace(/^Bearer\s+/i, "");
    if (token !== config.token) {
      reply.code(401).send({ error: "unauthorized" });
      done();
      return;
    }

    const queryCategory = (request.query as { category?: unknown } | undefined)?.category;
    const bodyCategory = (request.body as { category?: unknown } | undefined)?.category;
    const requestedCategory = typeof bodyCategory === "string"
      ? bodyCategory
      : typeof queryCategory === "string" ? queryCategory : "default";
    if (!categories.includes(requestedCategory)) {
      reply.code(400).send({
        error: "category_not_registered",
        category: requestedCategory,
        registeredCategories: categories
      });
      done();
      return;
    }
    stores.withCategory(requestedCategory, done);
  });

  changeEvents.register(app, Boolean(translationService), () => stores.currentCategory);

  app.get("/api/health", async () => ({
    ok: true,
    service: "knowledge-ingest-server",
    version: "0.1.0",
    storeRoot: config.storeRoot,
    store: {
      type: "sqlite",
      indexPath: "index/{category}/*.sqlite3",
      categories
    },
    limits: {
      fetchTimeoutMs: config.fetchTimeoutMs,
      maxHtmlBytes: config.maxHtmlBytes,
      maxImportBytes
    },
    search: effectiveSearch,
    embeddings: embedder
      ? { provider: embedder.provider, model: embedder.model, dim: embedder.dim }
      : { provider: "none" },
    ai: {
      enabled: aiEnabled,
      provider: chatConfig?.provider ?? "none",
      model: chatConfig?.model ?? null,
      remote: chatConfig ? !isLocalBaseUrl(chatConfig.baseUrl) : false
    },
    translation: translationService
      ? translationService.health()
      : {
          enabled: false,
          defaultTargetLang: translationConfig?.targetLang ?? "zh-CN",
          model: translationConfig?.model ?? null,
          partChars: translationConfig?.partChars ?? 0,
          concurrency: translationConfig?.concurrency ?? 1
        }
  }));

  // ── Ingest routes ──────────────────────────────────────────────────────

  function itemStatus(item: KnowledgeItem | null, fallbackUrl: string) {
    if (!item) return {
      normalizedUrl: fallbackUrl, urlHash: urlHash(fallbackUrl),
      state: "empty", hasRawdoc: false, hasDocument: false,
      itemId: undefined, docId: undefined, rawdocId: undefined
    };
    const title = item.title ?? undefined;
    const normalizedUrl = item.normalizedUrl || fallbackUrl;
    return {
      normalizedUrl,
      urlHash: item.identityHash,
      state: item.state === "captured" ? "captured" as const : "parsed" as const,
      hasRawdoc: Boolean(item.activeRawdocId),
      hasDocument: Boolean(item.activeDocId),
      originalUrl: item.originalUrl,
      canonicalUrl: item.canonicalUrl,
      itemId: item.itemId,
      docId: item.activeDocId,
      rawdocId: item.activeRawdocId,
      title,
      pageTitle: item.pageTitle ?? title,
      contentTitle: item.contentTitle ?? title,
      displayTitle: item.displayTitle || title || new URL(normalizedUrl).hostname,
      captureSavedAt: item.createdAt,
      captureUpdatedAt: item.updatedAt,
      parseUpdatedAt: item.parsedAt
    };
  }

  app.get("/api/ingest/status", async (request) => {
    const query = request.query as { url?: string };
    if (!query.url) throw new Error("url is required");
    return itemStatus(await store.status(query.url), query.url);
  });

  app.delete("/api/ingest", async (request) => {
    const query = request.query as { url?: string; mode?: "purge" | "remove" };
    if (!query.url) throw new Error("url is required");
    return store.deleteByUrl(query.url, query.mode === "purge" ? "purge" : "remove");
  });

  async function runPreview(input: KnowledgeCapturePreviewRequest) {
    const resolved = await resolveKnowledgeCaptureInput(input, effectiveConfig);
    const parsed = await parsePage(resolved);
    const status = itemStatus(await store.status(resolved.normalizedUrl), resolved.normalizedUrl);
    return { ...previewPayload(parsed), status };
  }

  async function runSave(input: KnowledgeCaptureSaveRequest) {
    const collectionTarget = input.collection;
    const lookupUrl = input.inputMode === "server_fetch"
      ? input.url
      : input.snapshot.canonicalUrl ?? input.snapshot.pageUrl;
    if (collectionTarget && !input.overwrite) {
      const existing = await store.status(lookupUrl);
      if (existing?.activeDocId) {
        const collection = await store.upsertCollection({
          collectionId: collectionTarget.strategy === "update" ? collectionTarget.collectionId : undefined,
          title: collectionTarget.title,
          rootUrl: collectionTarget.rootUrl,
          normalizedRootUrl: normalizeUrlForKnowledge(collectionTarget.rootUrl),
          sourceType: "manual_section"
        });
        const normalizedUrl = existing.normalizedUrl || lookupUrl;
        await store.addExistingCollectionMember({
          collectionId: collection.collectionId,
          normalizedUrl,
          orderIndex: collectionTarget.orderIndex,
          depth: collectionTarget.depth,
          source: collectionTarget.source
        });
        const collectionDetail = await store.loadCollection(collection.collectionId);
        return {
          status: itemStatus(existing, normalizedUrl),
          saved: false,
          reusedExisting: true,
          collection: collectionDetail.collection
        };
      }
    }

    const resolved = await resolveKnowledgeCaptureInput(input, effectiveConfig);
    const parsed = await parsePage(resolved, { selectedCandidateId: input.candidateId });
    const markdown = documentToMarkdown(parsed.document);
    const collection = collectionTarget
      ? await store.upsertCollection({
        collectionId: collectionTarget.strategy === "update" ? collectionTarget.collectionId : undefined,
        title: collectionTarget.title,
        rootUrl: collectionTarget.rootUrl,
        normalizedRootUrl: normalizeUrlForKnowledge(collectionTarget.rootUrl),
        sourceType: "manual_section"
      })
      : undefined;
    const paths = await store.save({
      normalizedUrl: resolved.normalizedUrl,
      html: resolved.html,
      rawdoc: parsed.rawdoc,
      document: parsed.document,
      markdown,
      category: input.category,
      ...(collection ? {
        collectionMember: {
          collectionId: collection.collectionId,
          orderIndex: collectionTarget?.orderIndex,
          depth: collectionTarget?.depth,
          source: collectionTarget?.source
        }
      } : {})
    });
    const status = itemStatus(await store.status(resolved.normalizedUrl), resolved.normalizedUrl);
    const collectionDetail = collection
      ? await store.loadCollection(collection.collectionId)
      : undefined;
    return {
      ...previewPayload(parsed),
      status,
      saved: true,
      paths,
      ...(collectionDetail ? { collection: collectionDetail.collection } : {})
    };
  }

  app.post("/api/ingest/preview", { bodyLimit: config.maxHtmlBytes }, async (request) => {
    return runPreview(KnowledgeCapturePreviewRequestSchema.parse(request.body));
  });

  app.post("/api/ingest/save", { bodyLimit: config.maxHtmlBytes }, async (request, reply) => {
    const input = KnowledgeCaptureSaveRequestSchema.parse(request.body);
    if (input.category && !categories.includes(input.category)) {
      return reply.code(400).send({ error: "category_not_registered", category: input.category, registeredCategories: categories });
    }
    return runSave(input);
  });

  app.post("/api/collections/pages", { bodyLimit: config.maxHtmlBytes }, async (request, reply) => {
    const input = CollectionPageSaveRequestSchema.parse(request.body);
    if (input.category && !categories.includes(input.category)) {
      return reply.code(400).send({ error: "category_not_registered", category: input.category, registeredCategories: categories });
    }
    return runSave(input);
  });

  const CaptureRequestSchema = z.object({
    url: z.string().url(),
    mode: z.enum(["document", "links"]).optional(),
    waitMs: z.number().int().min(500).max(60000).optional(),
    save: z.boolean().optional(),
    candidateId: z.string().optional(),
    overwrite: z.boolean().optional(),
    category: z.string().min(1).max(64).optional(),
    keepOpen: z.boolean().optional(),
    tabId: z.number().int().positive().optional(),
    collection: KnowledgeCollectionTargetSchema.optional(),
    scope: z.object({
      sameOrigin: z.boolean().optional(),
      pathPrefix: z.string().optional(),
      maxItems: z.number().int().positive().max(200).optional()
    }).optional()
  });

  app.get("/api/capture/status", async () => ({
    agentConnected: captureHub.connected
  }));

  app.post("/api/capture", async (request, reply) => {
    const body = CaptureRequestSchema.parse(request.body);
    if (body.category && !categories.includes(body.category)) {
      return reply.code(400).send({ error: "category_not_registered", category: body.category, registeredCategories: categories });
    }
    if (body.tabId !== undefined && body.mode === "links") {
      return reply.code(400).send({
        error: "existing_tab_document_only",
        message: "An existing tab can only be captured in document mode; link discovery can navigate the page."
      });
    }
    if (!captureHub.connected) {
      return reply.code(503).send({
        error: "agent_unavailable",
        message: "capture agent is not connected; load the Knowledge Capture Relay extension and keep Chrome running"
      });
    }

    const startedAt = Date.now();
    if (body.mode === "links") {
      const found = await captureHub.discover(body.url, { waitMs: body.waitMs });
      if (found.blocked || !found.links) {
        return reply.code(422).send({
          error: "capture_blocked",
          blockReasons: found.blockReasons ?? ["no-links"],
          textSample: found.textSample
        });
      }
      const discovered = await discoverItems(found.links.pageUrl || body.url, found.links.candidates, body.scope);
      return {
        ...discovered,
        title: found.links.title,
        capture: { agent: "extension", waitedMs: Date.now() - startedAt }
      };
    }

    const captured = await captureHub.capture(body.url, {
      waitMs: body.waitMs,
      ...(body.tabId === undefined ? {} : { tabId: body.tabId })
    });
    if (captured.blocked || !captured.snapshot) {
      return reply.code(422).send({
        error: "capture_blocked",
        blockReasons: captured.blockReasons ?? ["no-snapshot"],
        textSample: captured.textSample
      });
    }

    const snapshot = captured.snapshot;
    const input = { inputMode: "browser_html" as const, snapshot };
    const result = body.save
      ? await runSave({
        ...input,
        candidateId: body.candidateId,
        overwrite: body.overwrite,
        category: body.category,
        collection: body.collection
      })
      : await runPreview(input);

    return {
      ...result,
      capture: {
        agent: "extension",
        waitedMs: Date.now() - startedAt,
        reusedTab: captured.reusedTab === true,
        domLength: snapshot.diagnostics?.htmlLength ?? snapshot.html.length,
        textLength: snapshot.diagnostics?.textLength ?? snapshot.text?.length ?? 0
      }
    };
  });

  app.register(async (scope) => {
    scope.get("/agent", { websocket: true }, (socket, request) => {
      const requestedToken = new URL(request.url, "http://127.0.0.1").searchParams.get("token");
      if (requestedToken !== config.token) {
        socket.close(1008, "unauthorized");
        return;
      }
      captureHub.attach(socket);
    });
  });

  app.post("/api/ingest/reparse", async (request) => {
    const input = KnowledgeCaptureReparseRequestSchema.parse(request.body);
    const capture = await store.loadCaptureByUrl(input.url);
    const resolved = resolvedInputFromCapture(capture.rawdoc, capture.html);
    const parsed = await parsePage(resolved, { rawdocId: capture.rawdoc.rawdoc_id });
    const markdown = documentToMarkdown(parsed.document);
    const paths = await store.save({
      normalizedUrl: resolved.normalizedUrl,
      html: resolved.html,
      rawdoc: parsed.rawdoc,
      document: parsed.document,
      markdown
    });
    const status = itemStatus(await store.status(resolved.normalizedUrl), resolved.normalizedUrl);
    return { ...previewPayload(parsed), status, saved: true, paths };
  });

  app.get("/api/categories", async () => ({ categories, defaultCategory: "default" }));

  app.get("/api/items", async (request, reply) => {
    const query = request.query as { sourceType?: string; limit?: string; category?: string; tag?: string };
    if (query.category && !categories.includes(query.category)) {
      return reply.code(400).send({ error: "category_not_registered", category: query.category, registeredCategories: categories });
    }
    return store.listItems(query.sourceType, query.limit ? Number(query.limit) : undefined, {
      category: query.category,
      tag: query.tag
    });
  });

  app.get("/api/reader-list", async (request) => {
    const query = request.query as {
      sourceType?: string;
      tag?: string;
      page?: string;
      pageSize?: string;
    };
    return store.listReaderEntries({
      sourceType: query.sourceType,
      tag: query.tag,
      page: query.page ? Number(query.page) : undefined,
      pageSize: query.pageSize ? Number(query.pageSize) : undefined
    });
  });

  app.get("/api/reader-list/bootstrap", async (request) => {
    const query = request.query as {
      sourceType?: string;
      tag?: string;
      page?: string;
      pageSize?: string;
      category?: string;
    };
    const [page, tags] = await Promise.all([
      store.listReaderEntries({
        sourceType: query.sourceType,
        tag: query.tag,
        page: query.page ? Number(query.page) : undefined,
        pageSize: query.pageSize ? Number(query.pageSize) : undefined
      }),
      store.listTags(query.category)
    ]);
    return {
      ...page,
      tags,
      categories,
      defaultCategory: "default" as const
    };
  });

  app.get("/api/tags", async (request, reply) => {
    const query = request.query as { category?: string };
    if (query.category && !categories.includes(query.category)) {
      return reply.code(400).send({ error: "category_not_registered", category: query.category, registeredCategories: categories });
    }
    return { tags: await store.listTags(query.category) };
  });

  app.get("/api/items/:itemId", async (request) => {
    const params = request.params as { itemId: string };
    return store.loadItemDetail(params.itemId);
  });

  const readerItemDetail = (itemId: string) => store.loadItemDetail(itemId).catch((error: unknown) => {
    if (error instanceof Error && error.message === "Item not found") return undefined;
    throw error;
  });

  app.get("/api/reader/:itemId/bootstrap", async (request, reply) => {
    const params = request.params as { itemId: string };
    const detail = await readerItemDetail(params.itemId);
    if (!detail) return reply.code(404).send({ error: "item_not_found" });
    const documentId = detail.document?.doc_id ?? detail.item.activeDocId ?? null;
    const [outline, annotations] = documentId
      ? await Promise.all([
        store.loadOutline(documentId),
        store.loadAnnotations(documentId)
      ])
      : [undefined, []];
    const result = {
      ...detail,
      documentId,
      outline: outline ?? null,
      annotations
    };
    const etag = `"${sha256Text(JSON.stringify(result))}"`;
    reply
      .header("etag", etag)
      .header("cache-control", "private, no-cache")
      .header("access-control-expose-headers", "etag");
    if (matchesEtag(request.headers["if-none-match"], etag)) {
      return reply.code(304).send();
    }
    return reply.send(result);
  });

  app.get("/api/items/:itemId/reading-progress", async (request, reply) => {
    const params = request.params as { itemId: string };
    const result = await store.loadReadingProgress(params.itemId);
    if (!result) {
      return reply.code(404).send({ error: "item_not_found", message: "Knowledge item was not found." });
    }
    return result;
  });

  app.put("/api/items/:itemId/reading-progress", async (request, reply) => {
    const params = request.params as { itemId: string };
    const body = KnowledgeItemReadingProgressRequestSchema.safeParse(request.body);
    if (!body.success) {
      return reply.code(400).send({
        error: "bad_request",
        message: "section_id must be a non-empty string or null, and expected_revision must be a non-negative integer."
      });
    }
    const result = await store.updateReadingProgress(
      params.itemId,
      body.data.section_id,
      body.data.expected_revision
    );
    if (!result) {
      return reply.code(404).send({ error: "item_not_found", message: "Knowledge item was not found." });
    }
    if (result.status === "conflict") {
      return reply.code(409).send({
        error: "reading_progress_conflict",
        currentProgress: result.progress
      });
    }
    return { itemId: result.itemId, progress: result.progress };
  });

  // ── Sync routes (reader clients) ───────────────────────────────────────

  app.get("/api/sync/catalog", async (request, reply) => {
    const items = await store.listCatalogItems();
    const entries = items.map((item) => ({
      itemId: item.itemId,
      docId: item.docId,
      title: item.title,
      sourceType: item.sourceType,
      state: item.state,
      updatedAt: item.updatedAt,
      parsedAt: item.parsedAt,
      contentHash: item.contentHash,
      packageBytes: item.contentBytes,
      assetCount: item.assetCount,
      sectionCount: item.sectionCount,
      sourceUrl: item.sourceUrl
    }));
    // The ETag covers the item payload only, so repeated syncs can hit 304
    // even though serverTime changes on every request.
    const etag = `"${sha256Text(JSON.stringify({ schemaVersion: PACKAGE_SCHEMA_VERSION, items: entries }))}"`;
    if (matchesEtag(request.headers["if-none-match"], etag)) {
      return reply.code(304).header("etag", etag).send();
    }
    return reply.header("etag", etag).send({
      schemaVersion: PACKAGE_SCHEMA_VERSION,
      serverTime: new Date().toISOString(),
      items: entries
    });
  });

  app.get("/api/sync/items/:itemId/meta", async (request, reply) => {
    const params = request.params as { itemId: string };
    const detail = await store.loadItemDetail(params.itemId).catch(() => undefined);
    if (!detail) {
      return reply.code(404).send({ error: "item_not_found", message: "Knowledge item was not found." });
    }
    const docId = detail.document?.doc_id ?? detail.item.activeDocId ?? null;
    const progress = await store.loadReadingProgress(params.itemId);
    return {
      schemaVersion: PACKAGE_SCHEMA_VERSION,
      item: detail.item,
      documentId: docId,
      rawdoc: detail.rawdoc ?? null,
      annotations: docId ? await store.loadAnnotations(docId) : [],
      readingProgress: progress?.progress ?? null,
      collections: detail.collectionIds ?? []
    };
  });

  app.get("/api/sync/items/:itemId/rawdoc", async (request, reply) => {
    const params = request.params as { itemId: string };
    const loaded = await store.loadRawdocBytes(params.itemId);
    if (!loaded) {
      return reply.code(404).send({ error: "rawdoc_not_available", message: "Raw document was not found." });
    }
    const etag = `"${sha256Buffer(loaded.bytes)}"`;
    if (matchesEtag(request.headers["if-none-match"], etag)) {
      return reply.code(304).header("etag", etag).send();
    }
    return reply
      .header("etag", etag)
      .header("cache-control", "private, no-store")
      .header("x-content-ext", loaded.contentExt)
      .header("x-content-type", loaded.contentType ?? guessContentType(`rawdoc.${loaded.contentExt}`))
      .type(loaded.contentType ?? guessContentType(`rawdoc.${loaded.contentExt}`))
      .send(loaded.bytes);
  });

  app.get("/api/sync/collections", async (request, reply) => {
    const payload = { collections: await store.exportCollections() };
    const etag = `"${sha256Text(JSON.stringify(payload))}"`;
    reply.header("etag", etag).header("cache-control", "private, no-cache");
    if (matchesEtag(request.headers["if-none-match"], etag)) return reply.code(304).send();
    return payload;
  });

  if (syncRunner) {
    app.post("/api/sync/run", async (_request, reply) => {
      try {
        return await syncRunner.run();
      } catch (error) {
        if (error instanceof SyncBusyError) {
          return reply.code(409).send({ error: "sync_in_progress", message: error.message });
        }
        throw error;
      }
    });

    app.get("/api/sync/status", async () => syncRunner.status());
  }

  app.get("/api/items/:itemId/package", async (request, reply) => {
    const params = request.params as { itemId: string };
    const loaded = await store.loadPackage(params.itemId);
    if (!loaded) {
      return reply.code(404).send({
        error: "package_not_available",
        message: "No parsed document is available for this item."
      });
    }

    const contentEtag = `"${loaded.contentHash}"`;
    if (matchesEtag(request.headers["if-none-match"], contentEtag)) {
      return reply.code(304).header("etag", contentEtag).send();
    }

    const manifest = buildPackageManifest({
      itemId: loaded.item.itemId,
      docId: loaded.document.doc_id,
      sourceType: loaded.item.sourceType,
      title: loaded.item.displayTitle ?? loaded.document.meta.title,
      contentHash: loaded.contentHash,
      generatedAt: loaded.document.meta.ingested_at,
      sections: loaded.document.sections.length,
      entries: loaded.entries,
      assets: loaded.entries
        .filter((entry) => entry.path.startsWith("assets/"))
        .map((entry) => ({
          assetId: entry.path.slice("assets/".length),
          path: entry.path,
          mediaType: guessContentType(entry.path),
          size: entry.bytes.byteLength
        })),
      warnings: loaded.warnings
    });

    const archive = buildZipArchive([
      { path: "manifest.json", bytes: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8") },
      ...loaded.entries
    ]);

    const range = request.headers.range;
    const resumable = request.headers["x-package-resume"] === "1" || range !== undefined;
    const etag = resumable ? `"zip-${sha256Buffer(archive)}"` : contentEtag;
    reply
      .header("etag", etag)
      .header("x-package-content-etag", contentEtag)
      .header("accept-ranges", "bytes")
      .header("cache-control", "private, no-store, no-transform");
    if (matchesEtag(request.headers["if-none-match"], etag)) {
      return reply.code(304).send();
    }
    const ifRange = request.headers["if-range"];
    if (range && (ifRange === undefined || ifRange === etag)) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (match) {
        const start = Number(match[1]);
        const end = match[2] ? Math.min(Number(match[2]), archive.length - 1) : archive.length - 1;
        if (start >= archive.length || start > end) {
          return reply.code(416).header("content-range", `bytes */${archive.length}`).send();
        }
        return reply.code(206)
          .header("content-range", `bytes ${start}-${end}/${archive.length}`)
          .type("application/zip")
          .send(archive.subarray(start, end + 1));
      }
    }
    return reply.type("application/zip").send(archive);
  });

  app.get("/api/documents/:docId", async (request) => {
    const params = request.params as { docId: string };
    return store.loadDocument(params.docId);
  });

  app.get("/api/documents/:docId/outline", async (request, reply) => {
    const params = request.params as { docId: string };
    const outline = await store.loadOutline(params.docId);
    if (!outline) {
      return reply.code(404).send({ error: "document_not_found", message: "Parsed document was not found." });
    }
    return reply.header("cache-control", "no-store").send(outline);
  });

  app.get("/api/documents/:docId/markdown", async (request, reply) => {
    const params = request.params as { docId: string };
    await reply.type("text/markdown; charset=utf-8").send(await store.loadMarkdown(params.docId));
  });

  app.get("/api/documents/:docId/annotations", async (request, reply) => {
    const params = request.params as { docId: string };
    const payload = { doc_id: params.docId, annotations: await store.loadAnnotations(params.docId) };
    const etag = `"${sha256Text(JSON.stringify(payload))}"`;
    reply.header("etag", etag).header("cache-control", "private, no-cache");
    if (matchesEtag(request.headers["if-none-match"], etag)) return reply.code(304).send();
    return payload;
  });

  app.get("/api/items/:itemId/annotations", async (request, reply) => {
    const params = request.params as { itemId: string };
    const detail = await readerItemDetail(params.itemId);
    if (!detail) return reply.code(404).send({ error: "item_not_found" });
    const docId = detail.document?.doc_id ?? detail.item?.activeDocId;
    if (!docId) return { doc_id: null, annotations: [] };
    return { doc_id: docId, annotations: await store.loadAnnotations(docId) };
  });

  app.get("/api/items/:itemId/annotations/:annotationId/context", async (request, reply) => {
    const { itemId, annotationId } = request.params as { itemId: string; annotationId: string };
    const { docId } = request.query as { docId?: string };
    const item = await store.loadItem(itemId);
    if (!item?.activeDocId || !docId || item.activeDocId !== docId) {
      return reply.code(404).send({ error: "annotation_context_not_found" });
    }
    const annotation = await store.loadAnnotationAnchor(docId, annotationId);
    const document = annotation && await store.loadDocument(docId);
    const context = annotation && document && buildAnnotationContext(document, annotation);
    if (!context) return reply.code(404).send({ error: "annotation_context_not_found" });
    return reply.header("cache-control", "private, no-store").send(context);
  });

  app.post("/api/documents/:docId/annotations", async (request) => {
    const params = request.params as { docId: string };
    const annotation = AnnotationSchema.parse(request.body);
    const saved = await store.saveAnnotation(params.docId, annotation);
    return { saved, annotation_id: annotation.annotation_id };
  });

  app.post("/api/items/:itemId/annotations", async (request) => {
    const params = request.params as { itemId: string };
    const detail = await store.loadItemDetail(params.itemId);
    const docId = detail.document?.doc_id ?? detail.item?.activeDocId;
    if (!docId) throw new Error("Item has no active document");
    const annotation = AnnotationSchema.parse(request.body);
    if (request.headers["if-match"] && annotation.doc_id !== docId) throw new AnnotationConflictError();
    const saved = await store.saveAnnotation(docId, annotation, request.headers["if-match"]);
    return { saved, annotation_id: annotation.annotation_id };
  });

  app.delete("/api/documents/:docId/annotations/:annotationId", async (request) => {
    const params = request.params as { docId: string; annotationId: string };
    await store.deleteAnnotation(params.docId, params.annotationId);
    return { deleted: true, annotation_id: params.annotationId };
  });

  app.delete("/api/items/:itemId/annotations/:annotationId", async (request) => {
    const params = request.params as { itemId: string; annotationId: string };
    const detail = await store.loadItemDetail(params.itemId);
    const docId = detail.document?.doc_id ?? detail.item?.activeDocId;
    if (!docId) throw new Error("Item has no active document");
    await store.deleteAnnotation(docId, params.annotationId, request.headers["if-match"]);
    return { deleted: true, annotation_id: params.annotationId };
  });

  app.delete("/api/documents/:docId/annotations", async (request) => {
    const params = request.params as { docId: string };
    const before = await store.loadAnnotations(params.docId);
    const count = before.length;
    await store.deleteAnnotationsForDoc(params.docId);
    return { deleted: true, doc_id: params.docId, count };
  });

  app.delete("/api/items/:itemId/annotations", async (request, reply) => {
    const params = request.params as { itemId: string };
    const detail = await store.loadItemDetail(params.itemId);
    const docId = detail.document?.doc_id ?? detail.item?.activeDocId;
    if (!docId) {
      reply.code(404);
      return { error: "Item has no active document" };
    }
    const before = await store.loadAnnotations(docId);
    const count = before.length;
    await store.deleteAnnotationsForDoc(docId);
    return { deleted: true, doc_id: docId, count };
  });

  app.get("/api/annotations", async () => {
    const rows = await store.listAnnotationItems();
    return {
      items: rows.map((row) => ({
        itemId: row.item_id,
        docId: row.doc_id,
        normalizedUrl: row.normalized_url,
        title: row.title ?? null,
        displayTitle: row.page_title ?? row.title ?? row.normalized_url ?? row.item_id,
        count: row.annotation_count,
        types: row.types
      }))
    };
  });

  if (translationService) {
    const translationEtag = (bundle: TranslationBundleResponse): string => {
      const payload = JSON.stringify({
        docId: bundle.docId,
        targetLang: bundle.targetLang,
        translation: bundle.translation
          ? {
              translationId: bundle.translation.translationId,
              status: bundle.translation.status,
              model: bundle.translation.model,
              promptVersion: bundle.translation.promptVersion,
              planHash: bundle.translation.planHash,
              unitCount: bundle.translation.unitCount,
              completedCount: bundle.translation.completedCount,
              failedCount: bundle.translation.failedCount
            }
          : null,
        parts: bundle.parts.map((part) => ({
          partId: part.partId,
          partIndex: part.partIndex,
          sourceHash: part.sourceHash,
          sourceChars: part.sourceChars,
          status: part.status,
          origin: part.origin,
          content: part.content,
          error: part.error
        })),
        plan: bundle.plan
      });
      return `"${createHash("sha256").update(payload).digest("hex")}"`;
    };

    const translationError = (reply: FastifyReply, error: unknown) => {
      if (error instanceof TranslationProviderUnavailableError) {
        reply.code(503);
        return { error: "provider_unavailable", message: error.message };
      }
      if (error instanceof TranslationRequestError) {
        reply.code(error.statusCode);
        return { error: error.code, message: error.message };
      }
      if (error instanceof z.ZodError) {
        reply.code(400);
        return {
          error: "invalid_request",
          message: error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; ")
        };
      }
      throw error;
    };

    const resolveItemDocId = async (itemId: string): Promise<string> => {
      let detail: Awaited<ReturnType<typeof store.loadItemDetail>>;
      try {
        detail = await store.loadItemDetail(itemId);
      } catch (error) {
        if (error instanceof Error && error.message === "Item not found") {
          throw new TranslationRequestError("no_document", "Item not found", 404);
        }
        throw error;
      }
      const docId = detail.document?.doc_id ?? detail.item?.activeDocId;
      if (!docId) throw new TranslationRequestError("no_document", "Item has no active document", 404);
      return docId;
    };

    const sendTranslationBundle = async (
      request: { headers: Record<string, string | string[] | undefined> },
      reply: FastifyReply,
      bundle: TranslationBundleResponse
    ) => {
      const etag = translationEtag(bundle);
      reply.header("ETag", etag);
      if (matchesEtag(request.headers["if-none-match"], etag)) {
        reply.code(304).send();
        return;
      }
      return bundle;
    };

    const queryString = (value: unknown): string | undefined =>
      typeof value === "string" && value.trim() ? value.trim() : undefined;

    const queryNumber = (value: unknown): number | undefined => {
      const raw = queryString(value);
      if (raw == null) return undefined;
      const number = Number(raw);
      return Number.isFinite(number) ? number : undefined;
    };

    const querySectionIds = (value: unknown): string[] | undefined => {
      const values = Array.isArray(value) ? value : value == null ? [] : [value];
      const ids = values
        .flatMap((entry) => String(entry).split(","))
        .map((entry) => entry.trim())
        .filter(Boolean);
      return ids.length > 0 ? ids : undefined;
    };

    const sourceOptions = (query: Record<string, unknown>) => ({
      targetLang: queryString(query.target_lang) ?? queryString(query.targetLang),
      maxChars: queryNumber(query.max_chars) ?? queryNumber(query.maxChars),
      cursor: queryNumber(query.cursor),
      contextChars: queryNumber(query.context_chars) ?? queryNumber(query.contextChars),
      sectionIds: querySectionIds(query.section_ids) ?? querySectionIds(query.sectionIds)
    });

    app.get("/api/items/:itemId/translations", async (request, reply) => {
      const params = request.params as { itemId: string };
      const query = request.query as { target_lang?: string; targetLang?: string };
      try {
        const docId = await resolveItemDocId(params.itemId);
        const bundle = await translationService.getBundle(
          store,
          { itemId: params.itemId, docId },
          query.target_lang ?? query.targetLang
        );
        return await sendTranslationBundle(request, reply, bundle);
      } catch (error) {
        return translationError(reply, error);
      }
    });

    app.get("/api/documents/:docId/translations", async (request, reply) => {
      const params = request.params as { docId: string };
      const query = request.query as { target_lang?: string; targetLang?: string; itemId?: string };
      try {
        const bundle = await translationService.getBundle(
          store,
          { itemId: query.itemId ?? null, docId: params.docId },
          query.target_lang ?? query.targetLang
        );
        return await sendTranslationBundle(request, reply, bundle);
      } catch (error) {
        return translationError(reply, error);
      }
    });

    app.get("/api/items/:itemId/translations/summary", async (request, reply) => {
      const params = request.params as { itemId: string };
      try {
        const docId = await resolveItemDocId(params.itemId);
        return await translationService.listTranslations(store, { itemId: params.itemId, docId });
      } catch (error) {
        return translationError(reply, error);
      }
    });

    app.get("/api/documents/:docId/translations/summary", async (request, reply) => {
      const params = request.params as { docId: string };
      const query = request.query as { itemId?: string };
      try {
        return await translationService.listTranslations(store, {
          itemId: query.itemId ?? null,
          docId: params.docId
        });
      } catch (error) {
        return translationError(reply, error);
      }
    });

    app.get("/api/items/:itemId/translation-source", async (request, reply) => {
      const params = request.params as { itemId: string };
      try {
        const docId = await resolveItemDocId(params.itemId);
        return await translationService.getSource(
          store,
          { itemId: params.itemId, docId },
          sourceOptions(request.query as Record<string, unknown>)
        );
      } catch (error) {
        return translationError(reply, error);
      }
    });

    app.get("/api/documents/:docId/translation-source", async (request, reply) => {
      const params = request.params as { docId: string };
      const query = request.query as Record<string, unknown>;
      try {
        return await translationService.getSource(
          store,
          { itemId: queryString(query.itemId) ?? null, docId: params.docId },
          sourceOptions(query)
        );
      } catch (error) {
        return translationError(reply, error);
      }
    });

    app.put("/api/items/:itemId/translations/units", async (request, reply) => {
      const params = request.params as { itemId: string };
      try {
        const body = TranslationUnitsRequestSchema.parse(request.body ?? {});
        const docId = await resolveItemDocId(params.itemId);
        const bundle = await translationService.saveUnits(
          store,
          { itemId: params.itemId, docId },
          body
        );
        return await sendTranslationBundle(request, reply, bundle);
      } catch (error) {
        return translationError(reply, error);
      }
    });

    app.put("/api/documents/:docId/translations/units", async (request, reply) => {
      const params = request.params as { docId: string };
      const query = request.query as { itemId?: string };
      try {
        const body = TranslationUnitsRequestSchema.parse(request.body ?? {});
        const bundle = await translationService.saveUnits(
          store,
          { itemId: query.itemId ?? null, docId: params.docId },
          body
        );
        return await sendTranslationBundle(request, reply, bundle);
      } catch (error) {
        return translationError(reply, error);
      }
    });

    app.delete("/api/items/:itemId/translations/units", async (request, reply) => {
      const params = request.params as { itemId: string };
      const query = request.query as Record<string, unknown>;
      try {
        const docId = await resolveItemDocId(params.itemId);
        return await translationService.deleteUnits(
          store,
          { itemId: params.itemId, docId },
          queryString(query.target_lang) ?? queryString(query.targetLang),
          {
            partIds: querySectionIds(query.part_ids) ?? querySectionIds(query.partIds),
            sectionIds: querySectionIds(query.section_ids) ?? querySectionIds(query.sectionIds)
          }
        );
      } catch (error) {
        return translationError(reply, error);
      }
    });

    app.delete("/api/documents/:docId/translations/units", async (request, reply) => {
      const params = request.params as { docId: string };
      const query = request.query as Record<string, unknown>;
      try {
        return await translationService.deleteUnits(
          store,
          { itemId: queryString(query.itemId) ?? null, docId: params.docId },
          queryString(query.target_lang) ?? queryString(query.targetLang),
          {
            partIds: querySectionIds(query.part_ids) ?? querySectionIds(query.partIds),
            sectionIds: querySectionIds(query.section_ids) ?? querySectionIds(query.sectionIds)
          }
        );
      } catch (error) {
        return translationError(reply, error);
      }
    });

    app.delete("/api/items/:itemId/translations", async (request, reply) => {
      const params = request.params as { itemId: string };
      const query = request.query as { target_lang?: string; targetLang?: string };
      try {
        const docId = await resolveItemDocId(params.itemId);
        const deleted = await translationService.deleteTranslation(
          store,
          docId,
          query.target_lang ?? query.targetLang
        );
        return { deleted, docId, targetLang: query.target_lang ?? query.targetLang ?? translationConfig!.targetLang };
      } catch (error) {
        return translationError(reply, error);
      }
    });

    app.delete("/api/documents/:docId/translations", async (request, reply) => {
      const params = request.params as { docId: string };
      const query = request.query as { target_lang?: string; targetLang?: string };
      try {
        const deleted = await translationService.deleteTranslation(
          store,
          params.docId,
          query.target_lang ?? query.targetLang
        );
        return { deleted, docId: params.docId, targetLang: query.target_lang ?? query.targetLang ?? translationConfig!.targetLang };
      } catch (error) {
        return translationError(reply, error);
      }
    });
  } else if (aiEnabled) {
    app.log.warn("AI is enabled but translation storage is disabled");
  }

  app.get("/api/assets/:assetId", async (request, reply) => {
    const params = request.params as { assetId: string };
    const asset = await store.loadAsset(params.assetId);
    await reply.type(asset.contentType).send(asset.bytes);
  });

  app.get("/api/items/:itemId/github-asset/:assetRef", async (request, reply) => {
    const params = request.params as { itemId: string; assetRef: string };
    const assetRef = decodeURIComponent(params.assetRef);
    const asset = await store.loadGitHubAssetReference(params.itemId, assetRef);
    if (asset.size != null && asset.size > githubLimits.maxAssetBytes) {
      throw new GitHubClientError("github_asset_too_large", 413);
    }
    const blob = asset.blobSha
      ? await githubClient.blob(asset.owner, asset.repo, asset.blobSha, githubLimits.maxAssetBytes)
      : await githubClient.contentFile(asset.owner, asset.repo, asset.path, asset.commitSha, githubLimits.maxAssetBytes);
    if (!blob) {
      throw new GitHubClientError("github_blob_invalid", 502);
    }
    await reply
      .header("cache-control", "private, no-store")
      .type(asset.mediaType)
      .send(blob.bytes);
  });

  app.get("/api/collections", async (request) => {
    const query = request.query as { limit?: string };
    return store.listCollections(query.limit ? Number(query.limit) : undefined);
  });

  app.get("/api/collections/by-doc", async (request) => {
    const query = request.query as { docId?: string };
    if (!query.docId) {
      return { collections: [] };
    }
    return store.getCollectionsByDocId(query.docId);
  });

  app.get("/api/collections/used-doc-ids", async () => {
    return store.getUsedCollectionDocIds();
  });

  app.get("/api/collections/:collectionId/navigation", async (request) => {
    const params = request.params as { collectionId: string };
    const query = request.query as { itemId?: string };
    if (!query.itemId) {
      return { previous: null, next: null };
    }
    return store.getCollectionNavigation(params.collectionId, query.itemId);
  });

  app.get("/api/collections/:collectionId", async (request) => {
    const params = request.params as { collectionId: string };
    return store.loadCollection(params.collectionId);
  });

  app.delete("/api/collections/:collectionId", async (request) => {
    const params = request.params as { collectionId: string };
    return store.deleteCollection(params.collectionId);
  });

  app.get("/api/collections/check-name", async (request) => {
    const query = request.query as { title?: string };
    if (!query.title?.trim()) {
      return { exists: false };
    }
    return store.checkCollectionName(query.title);
  });

  app.get("/api/search", async (request, reply) => {
    const query = request.query as {
      q?: string;
      limit?: string;
      docId?: string;
      url?: string;
      parserMethod?: string;
      trace?: string;
      category?: string;
    };
    if (query.category && !categories.includes(query.category)) {
      return reply.code(400).send({ error: "category_not_registered", category: query.category, registeredCategories: categories });
    }
    if (!query.q?.trim()) {
      throw new Error("q is required");
    }

    if (effectiveSearch === "off") {
      return {
        query: query.q,
        retriever: "disabled" as const,
        results: []
      };
    }

    return {
      query: query.q,
      retriever: store.retriever,
      results: await store.search(query.q, {
        limit: query.limit ? Number(query.limit) : undefined,
        docId: query.docId,
        url: query.url,
        parserMethod: query.parserMethod,
        trace: query.trace === "true" || query.trace === "1",
        category: query.category
      })
    };
  });

  app.get("/api/context", async (request, reply) => {
    const query = request.query as {
      q?: string;
      limit?: string;
      maxChars?: string;
      docId?: string;
      url?: string;
      parserMethod?: string;
      trace?: string;
      category?: string;
    };
    if (query.category && !categories.includes(query.category)) {
      return reply.code(400).send({ error: "category_not_registered", category: query.category, registeredCategories: categories });
    }
    if (!query.q?.trim()) {
      throw new Error("q is required");
    }

    return store.retrieveContext(query.q, {
      limit: query.limit ? Number(query.limit) : undefined,
      maxChars: query.maxChars ? Number(query.maxChars) : undefined,
      docId: query.docId,
      url: query.url,
      parserMethod: query.parserMethod,
      trace: query.trace === "true" || query.trace === "1",
      category: query.category
    });
  });

  app.get("/api/store/scan", async () => store.scanMaintenance());

  app.post("/api/search/reindex", async () => store.reindexSearch());

  app.post("/api/embeddings/reindex", async (request) => {
    const query = request.query as { force?: string };
    return store.indexPendingEmbeddings({ force: query.force === "true" || query.force === "1" });
  });

  app.get("/api/embeddings/stats", async () => store.embeddingStats());

  app.post("/api/store/clear", async (request) => {
    const parsed = StoreClearRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new Error("store clear confirmation is required");
    }
    return store.clearAll();
  });

  app.post("/api/store/clear-parsed", async (request) => {
    const parsed = StoreClearParsedRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new Error("store parsed-results clear confirmation is required");
    }
    return store.clearParsedResults();
  });

  app.post("/api/import/epub", async (request, reply) => {
    const input = parseEpubImportRequest(request.headers["content-type"], request.body);
    const category = input.category ?? (request.query as { category?: string }).category;
    if (category && !categories.includes(category)) {
      return reply.code(400).send({ error: "category_not_registered", category, registeredCategories: categories });
    }
    return stores.withCategory(category, async () => {
      const parsed = await parseEpub(input.file, {
        sourceUri: input.sourceUri,
        titleHint: input.titleHint,
        tags: input.tags,
        metadataOpf: input.metadataOpf,
        cover: input.cover,
        pandocRunner: config.epubPandocRunner
      });
      try {
        const documentWithAssets = await store.prepareDocumentAssets(parsed.document);
        const markdown = documentToMarkdown(documentWithAssets);
        const result = await store.saveImportItem({
          itemId: parsed.itemId,
          sourceType: "epub",
          sourceUri: parsed.rawdoc.source_uri ?? input.file,
          rawdocId: parsed.rawdoc.rawdoc_id,
          rawdoc: parsed.rawdoc,
          rawContentPath: input.file,
          document: documentWithAssets,
          markdown,
          pageTitle: parsed.rawdoc.metadata?.pageTitle as string | undefined,
          identityHash: parsed.identityHash,
          content: input.file,
          contentExt: "epub",
          epubMetadata: parsed.epubMetadata,
          category
        });
        return {
          knowledgeItem: result.knowledgeItem,
          rawdoc: parsed.rawdoc,
          document: documentWithAssets,
          markdown,
          saved: true,
          paths: result.paths
        };
      } finally {
        await parsed.cleanup();
      }
    });
  });

  app.post("/api/code-references/preview", { bodyLimit: 8192 }, async (request, reply) => {
    reply.header("cache-control", "no-store");
    try {
      return await codePreview(request.body);
    } catch (error) {
      if (error instanceof PreviewError) return reply.code(error.status).send({ error: error.message });
      return reply.code(502).send({ error: "源码服务暂不可用" });
    }
  });

  app.post("/api/import/markdown", async (request, reply) => {
    const input = parseMarkdownImportRequest(request.headers["content-type"], request.body);
    const category = input.category ?? (request.query as { category?: string }).category;
    if (category && !categories.includes(category)) {
      return reply.code(400).send({ error: "category_not_registered", category, registeredCategories: categories });
    }
    return stores.withCategory(category, async () => {
      if (input.assets.length > 0 && !input.relativePath) {
        throw new Error("resource_root_markdown_required: relativePath is required when local assets are uploaded");
      }
      const parsed = await parseMarkdown(input.file, {
        sourceUri: input.sourceUri ?? input.fileName,
        relativePath: input.relativePath,
        tags: input.tags,
        assets: input.assets
      });
      try {
        const documentWithAssets = await store.prepareDocumentAssets(parsed.document);
        const markdown = documentToMarkdown(documentWithAssets);
        const result = await store.saveImportItem({
          itemId: parsed.itemId,
          sourceType: "markdown",
          sourceUri: parsed.rawdoc.source_uri,
          rawdocId: parsed.rawdoc.rawdoc_id,
          rawdoc: parsed.rawdoc,
          rawContentPath: input.file,
          document: documentWithAssets,
          markdown,
          pageTitle: documentWithAssets.meta.title,
          language: documentWithAssets.meta.language,
          creators: documentWithAssets.meta.authors,
          tags: documentWithAssets.meta.tags,
          identityHash: parsed.identityHash,
          content: input.file,
          contentExt: "md",
          category
        });
        return {
          knowledgeItem: result.knowledgeItem,
          rawdoc: parsed.rawdoc,
          document: documentWithAssets,
          markdown,
          saved: true,
          paths: result.paths,
          ...(parsed.warnings.length ? { warnings: parsed.warnings } : {})
        };
      } finally {
        await parsed.cleanup();
      }
    });
  });

  app.post("/api/import/structured", async (request, reply) => {
    const parsedInput = StructuredImportRequestSchema.safeParse(request.body);
    if (!parsedInput.success) {
      return reply.code(400).send({
        error: "bad_request",
        message: parsedInput.error.issues
          .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
          .join("; ")
      });
    }
    const input = parsedInput.data;
    if (input.category && !categories.includes(input.category)) {
      return reply.code(400).send({ error: "category_not_registered", category: input.category, registeredCategories: categories });
    }
    const canonicalUrl = normalizeUrlForKnowledge(input.canonicalUrl ?? input.url);
    const existing = await store.status(canonicalUrl);
    if (existing && !input.overwrite) {
      return reply.code(409).send({ error: "item_exists", itemId: existing.itemId });
    }

    const tags = structuredImportTags(input);
    const sourceMarkdown = structuredImportMarkdown(input);
    const parsed = await parseMarkdown(Buffer.from(sourceMarkdown, "utf8"), {
      sourceUri: canonicalUrl,
      titleHint: input.title,
      tags
    });
    try {
      parsed.itemId = existing?.itemId ?? `url:sha256:${urlHash(canonicalUrl)}`;
      parsed.identityHash = urlHash(canonicalUrl);
      parsed.rawdoc.source_uri = canonicalUrl;
      parsed.rawdoc.metadata = {
        ...(parsed.rawdoc.metadata ?? {}),
        ...structuredImportMetadata(input, canonicalUrl)
      };
      parsed.document.meta.title = input.title;
      parsed.document.meta.page_title = input.title;
      parsed.document.meta.authors = input.authors ?? [];
      parsed.document.meta.published_at = input.publishedAt ?? null;
      if (input.language) {
        parsed.document.meta.language = input.language;
      }
      parsed.document.meta.tags = tags;
      parsed.document.meta.source.url = canonicalUrl;

      const documentWithAssets = await store.prepareDocumentAssets(parsed.document);
      const markdown = documentToMarkdown(documentWithAssets);
      const result = await store.saveImportItem({
        itemId: parsed.itemId,
        sourceType: "markdown",
        sourceUri: canonicalUrl,
        originalUrl: input.url,
        urlAlias: canonicalUrl,
        inputMode: "structured_import",
        rawdocId: parsed.rawdoc.rawdoc_id,
        rawdoc: parsed.rawdoc,
        rawContentPath: Buffer.from(sourceMarkdown, "utf8"),
        document: documentWithAssets,
        markdown,
        pageTitle: input.title,
        language: input.language,
        creators: input.authors ?? [],
        tags,
        identityHash: parsed.identityHash,
        content: Buffer.from(sourceMarkdown, "utf8"),
        contentExt: "md",
        category: input.category
      });
      return {
        knowledgeItem: result.knowledgeItem,
        rawdoc: parsed.rawdoc,
        document: documentWithAssets,
        markdown,
        saved: true,
        paths: result.paths,
        ...(parsed.warnings.length ? { warnings: parsed.warnings } : {})
      };
    } finally {
      await parsed.cleanup();
    }
  });

  app.post("/api/import/github/markdown/scan", async (request, reply) => {
    const input = parseGitHubMarkdownRequest(request.body);
    if (input.category && !categories.includes(input.category)) {
      return reply.code(400).send({ error: "category_not_registered", category: input.category, registeredCategories: categories });
    }
    const fetched = await loadGitHubMarkdown(input);
    return githubScanResponse(fetched);
  });

  app.post("/api/import/github/markdown", async (request, reply) => {
    const input = parseGitHubMarkdownRequest(request.body);
    if (input.category && !categories.includes(input.category)) {
      return reply.code(400).send({ error: "category_not_registered", category: input.category, registeredCategories: categories });
    }
    const fetched = await loadGitHubMarkdown(input);
    const results: GitHubMarkdownImportResponse["results"] = [];
    for (const document of fetched.documents) {
      try {
        const saved = await saveGitHubMarkdownDocument(store, fetched, document, input.tags, undefined, input.category);
        results.push({
          path: document.path,
          saved: true,
          knowledgeItem: saved.knowledgeItem,
          ...(saved.warnings.length ? { warnings: saved.warnings } : {})
        });
      } catch (error) {
        results.push({
          path: document.path,
          saved: false,
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }
    return { commitSha: fetched.commitSha, results };
  });

  app.get("/api/items/:itemId/update-status", async (request): Promise<GitHubMarkdownUpdateStatusResponse> => {
    const params = request.params as { itemId: string };
    const detail = await store.loadItemDetail(params.itemId);
    const source = githubSourceFromRawdoc(detail.rawdoc?.metadata);
    if (!source) {
      throw new Error("GitHub update status is only supported for GitHub Markdown items");
    }
    const checkedAt = new Date().toISOString();
    const currentCommitSha = await githubClient.resolveRef(source.owner, source.repo, source.ref);
    if (currentCommitSha === source.commitSha) {
      return { status: "up_to_date", commitSha: currentCommitSha, checkedAt };
    }

    let remoteBlobSha: string | undefined;
    try {
      const files = await githubClient.contents(source.owner, source.repo, source.path, currentCommitSha);
      remoteBlobSha = files.find((file) => file.type === "blob" && file.path === source.path)?.sha;
    } catch (error) {
      if (error instanceof GitHubClientError && error.code === "github_access_denied") {
        return { status: "unavailable", commitSha: currentCommitSha, checkedAt };
      }
      throw error;
    }
    if (!remoteBlobSha) {
      return { status: "remote_deleted", commitSha: currentCommitSha, checkedAt };
    }
    return {
      status: remoteBlobSha === source.blobSha ? "up_to_date" : "update_available",
      commitSha: currentCommitSha,
      checkedAt
    };
  });

  app.post("/api/items/:itemId/refresh", async (request): Promise<GitHubMarkdownRefreshResponse> => {
    const params = request.params as { itemId: string };
    const detail = await store.loadItemDetail(params.itemId);
    const source = githubSourceFromRawdoc(detail.rawdoc?.metadata);
    if (!source) {
      throw new Error("GitHub refresh is only supported for GitHub Markdown items");
    }
    const checkedAt = new Date().toISOString();
    const currentCommitSha = await githubClient.resolveRef(source.owner, source.repo, source.ref);
    if (currentCommitSha === source.commitSha) {
      await store.updateRawdocMetadata(params.itemId, {
        ...(detail.rawdoc?.metadata ?? {}),
        lastCheckedAt: checkedAt
      });
      return {
        updated: false,
        status: "up_to_date",
        commitSha: currentCommitSha,
        checkedAt
      };
    }

    const currentMarkdown = /\.(?:md|markdown)$/i.test(source.path)
      ? await githubClient.contentFile(
        source.owner,
        source.repo,
        source.path,
        currentCommitSha,
        githubLimits.maxMarkdownBytes
      )
      : undefined;
    if (currentMarkdown && currentMarkdown.sha === source.blobSha) {
      await store.updateRawdocMetadata(params.itemId, {
        ...(detail.rawdoc?.metadata ?? {}),
        commitSha: currentCommitSha,
        lastCheckedAt: checkedAt,
        syncStatus: "up_to_date"
      });
      return {
        updated: false,
        status: "up_to_date",
        commitSha: currentCommitSha,
        checkedAt
      };
    }

    let fetched: GitHubMarkdownFetchResult;
    try {
      fetched = await loadGitHubMarkdown({
        owner: source.owner,
        repo: source.repo,
        ref: source.ref,
        path: source.path,
        tags: detail.item.tags
      }, {
        commitSha: currentCommitSha,
        ...(source.private != null ? { private: source.private } : {}),
        ...(currentMarkdown ? { directContent: currentMarkdown } : {})
      }, false);
    } catch (error) {
      if (error instanceof GitHubClientError && error.code === "github_no_markdown_files") {
        await store.updateRawdocMetadata(params.itemId, {
          ...(detail.rawdoc?.metadata ?? {}),
          commitSha: currentCommitSha,
          lastCheckedAt: checkedAt,
          syncStatus: "remote_deleted"
        });
        return {
          updated: false,
          status: "remote_deleted",
          commitSha: currentCommitSha,
          checkedAt
        };
      }
      throw error;
    }
    const currentDocument = fetched.documents.find((document) => document.path === source.path);
    if (!currentDocument) {
      throw new GitHubClientError("github_no_markdown_files", 404);
    }
    if (currentDocument.blobSha === source.blobSha) {
      await store.updateRawdocMetadata(params.itemId, {
        ...(detail.rawdoc?.metadata ?? {}),
        commitSha: fetched.commitSha,
        lastCheckedAt: checkedAt,
        syncStatus: "up_to_date"
      });
      return {
        updated: false,
        status: "up_to_date",
        commitSha: fetched.commitSha,
        checkedAt
      };
    }

    const saved = await saveGitHubMarkdownDocument(store, fetched, currentDocument, detail.item.tags, checkedAt);
    return {
      updated: true,
      status: "updated",
      commitSha: fetched.commitSha,
      oldCommitSha: source.commitSha,
      checkedAt,
      knowledgeItem: saved.knowledgeItem,
      rawdoc: saved.rawdoc,
      document: saved.document,
      markdown: saved.markdown,
      ...(saved.warnings.length ? { warnings: saved.warnings } : {})
    };
  });

  app.post("/api/items/:itemId/reparse", async (request): Promise<EpubImportResponse | MarkdownImportResponse> => {
    const params = request.params as { itemId: string };
    const capture = await store.loadRawContentForItem(params.itemId);
    const oldDocId = capture.item.activeDocId;

    if (capture.rawdoc.source_type === "epub") {
      const epubBuffer = capture.contentExt === "epub"
        ? Buffer.from(capture.content, "base64")
        : Buffer.from(capture.content);
      const parsed = await parseEpub(epubBuffer, {
        rawdocId: capture.rawdoc.rawdoc_id,
        sourceUri: capture.rawdoc.source_uri,
        calibreMetadata: calibreMetadataFromRawdoc(capture.rawdoc),
        pandocRunner: config.epubPandocRunner,
        toc: Array.isArray(capture.toc) ? capture.toc as TocEntry[] : undefined
      });
      try {
        if (oldDocId) {
          await store.deleteDerivedArtifacts(oldDocId);
        }
        const documentWithAssets = await store.prepareDocumentAssets(parsed.document);
        const markdown = documentToMarkdown(documentWithAssets);
        const rawdoc = {
          ...parsed.rawdoc,
          metadata: {
            ...parsed.rawdoc.metadata,
            reparsedFromItemId: capture.item.itemId
          }
        };
        const result = await store.saveReparseResult({
          itemId: capture.item.itemId,
          sourceType: capture.rawdoc.source_type,
          sourceUri: capture.rawdoc.source_uri,
          rawdocId: capture.rawdoc.rawdoc_id,
          rawdoc,
          document: documentWithAssets,
          markdown,
          pageTitle: capture.item.title,
          language: capture.item.language,
          creators: capture.item.creators,
          identityHash: capture.item.identityHash
        });
        return {
          knowledgeItem: result.knowledgeItem,
          rawdoc,
          document: documentWithAssets,
          markdown,
          saved: true as const,
          paths: result.paths
        };
      } finally {
        await parsed.cleanup();
      }
    }

    if (capture.rawdoc.source_type === "markdown") {
      if (capture.rawdoc.metadata?.provider === "github") {
        const source = githubSourceFromRawdoc(capture.rawdoc.metadata);
        if (!source) throw new Error("GitHub item metadata is incomplete");
        const fetched = await loadGitHubMarkdown({
          owner: source.owner,
          repo: source.repo,
          ref: source.ref,
          path: source.path,
          tags: capture.item.tags
        }, {
          ...(source.private != null ? { private: source.private } : {})
        }, false);
        const sourceDocument = fetched.documents.find((document) => document.path === source.path);
        if (!sourceDocument) throw new GitHubClientError("github_no_markdown_files", 404);
        const saved = await saveGitHubMarkdownDocument(store, fetched, sourceDocument, capture.item.tags);
        return {
          knowledgeItem: saved.knowledgeItem,
          rawdoc: saved.rawdoc,
          document: saved.document,
          markdown: saved.markdown,
          saved: true,
          paths: saved.paths,
          ...(saved.warnings.length ? { warnings: saved.warnings } : {})
        };
      }
      const oldDocument = oldDocId ? await store.loadDocument(oldDocId) : undefined;
      const parsed = await parseMarkdown(Buffer.from(capture.content, "utf8"), {
        rawdocId: capture.rawdoc.rawdoc_id,
        sourceUri: capture.rawdoc.source_uri,
        relativePath: stringValue(capture.rawdoc.metadata?.relativePath),
        tags: capture.item.tags,
        assets: await loadStoredMarkdownAssets(store, oldDocument)
      });
      try {
        if (oldDocId) {
          await store.deleteDerivedArtifacts(oldDocId);
        }
        const documentWithAssets = await store.prepareDocumentAssets(parsed.document);
        const markdown = documentToMarkdown(documentWithAssets);
        const rawdoc = {
          ...parsed.rawdoc,
          metadata: {
            ...parsed.rawdoc.metadata,
            reparsedFromItemId: capture.item.itemId
          }
        };
        const result = await store.saveReparseResult({
          itemId: capture.item.itemId,
          sourceType: "markdown",
          sourceUri: capture.rawdoc.source_uri,
          rawdocId: capture.rawdoc.rawdoc_id,
          rawdoc,
          document: documentWithAssets,
          markdown,
          pageTitle: capture.item.title,
          language: capture.item.language,
          creators: capture.item.creators,
          tags: capture.item.tags,
          identityHash: capture.item.identityHash
        });
        return {
          knowledgeItem: result.knowledgeItem,
          rawdoc,
          document: documentWithAssets,
          markdown,
          saved: true,
          paths: result.paths,
          ...(parsed.warnings.length ? { warnings: parsed.warnings } : {})
        };
      } finally {
        await parsed.cleanup();
      }
    }

    const html = capture.content;
    const resolved = resolvedInputFromCapture(capture.rawdoc, html);
    const parsed = await parsePage(resolved, { rawdocId: capture.rawdoc.rawdoc_id });

    if (oldDocId) {
      await store.deleteDerivedArtifacts(oldDocId);
    }
    const documentWithAssets = await store.prepareDocumentAssets(parsed.document);
    const markdown = documentToMarkdown(documentWithAssets);
    const rawdoc = {
      ...parsed.rawdoc,
      metadata: {
        ...parsed.rawdoc.metadata,
        reparsedFromItemId: capture.item.itemId
      }
    };
    const result = await store.saveReparseResult({
      itemId: capture.item.itemId,
      sourceType: capture.rawdoc.source_type,
      sourceUri: capture.rawdoc.source_uri,
      rawdocId: capture.rawdoc.rawdoc_id,
      rawdoc,
      document: documentWithAssets,
      markdown,
      pageTitle: capture.item.title,
      language: capture.item.language,
      creators: capture.item.creators,
      identityHash: capture.item.identityHash
    });
    return {
      knowledgeItem: result.knowledgeItem,
      rawdoc,
      document: documentWithAssets,
      markdown,
      saved: true as const,
      paths: result.paths
    };
  });

  app.delete("/api/items/:itemId", async (request) => {
    const params = request.params as { itemId: string };
    const query = request.query as { mode?: "purge" | "remove" };
    return store.deleteItem(params.itemId, query.mode === "purge" ? "purge" : "remove");
  });

  async function discoverItems(
    pageUrlInput: string,
    candidates: Array<{ url: string; text?: string; titleHint?: string; source?: string; order?: number; depth?: number }>,
    scopeInput?: { sameOrigin?: boolean; pathPrefix?: string; maxItems?: number }
  ) {
    const scope = { sameOrigin: true, maxItems: 50, ...scopeInput };
    const pageUrl = new URL(pageUrlInput);
    const pathPrefix = scope.pathPrefix ?? defaultPathPrefix(pageUrl.pathname);
    const seen = new Set<string>();
    const items = [];

    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index];
      const url = new URL(candidate.url);
      if (scope.sameOrigin && url.origin !== pageUrl.origin) {
        continue;
      }
      // Keep hash for same-origin URLs (SPA routing), strip for cross-origin
      const dedupUrl = url.origin === pageUrl.origin ? url.toString() : normalizeUrlForKnowledge(url.toString());
      if (seen.has(dedupUrl)) {
        continue;
      }
      seen.add(dedupUrl);
      const normalizedUrl = normalizeUrlForKnowledge(url.toString());
      if (items.length >= (scope.maxItems ?? 50)) {
        break;
      }

      const status = await store.status(normalizedUrl);
      items.push({
        url: url.toString(),
        normalizedUrl,
        titleHint: candidate.titleHint ?? candidate.text,
        source: candidate.source,
        order: candidate.order ?? index,
        depth: candidate.depth ?? 0,
        selectedByDefault: url.pathname.startsWith(pathPrefix),
        status: status?.state ?? "empty",
        docId: status?.activeDocId,
        rawdocId: status?.activeRawdocId
      });
    }

    return {
      pageUrl: pageUrlInput,
      items,
      stats: {
        inputCount: candidates.length,
        dedupedCount: seen.size,
        selectedCount: items.filter((item) => item.selectedByDefault).length
      }
    };
  }

  app.post("/api/batch/discover", async (request) => {
    const input = BatchDiscoverRequestSchema.parse(request.body);
    return discoverItems(input.pageUrl, input.candidates, input.scope);
  });

  app.post("/api/batch/jobs", async (request) => {
    const input = BatchJobCreateRequestSchema.parse(request.body);
    const rawItems: Array<{
      url: string;
      titleHint?: string;
      source?: string;
      order?: number;
      depth?: number;
    }> = input.items?.length
      ? input.items
      : (input.urls ?? []).map((url, index) => ({ url, order: index }));
    const seen = new Set<string>();
    const items = rawItems
      .map((item, index) => ({
        url: item.url,
        normalizedUrl: normalizeUrlForKnowledge(item.url),
        titleHint: item.titleHint,
        source: item.source,
        orderIndex: item.order ?? index,
        depth: item.depth ?? 0
      }))
      .filter((item) => {
        if (seen.has(item.normalizedUrl)) {
          return false;
        }
        seen.add(item.normalizedUrl);
        return true;
      })
      .sort((left, right) => left.orderIndex - right.orderIndex);

    const collection = await store.upsertCollection({
      collectionId: input.collection.strategy === "update" ? input.collection.collectionId : undefined,
      title: input.collection.title,
      rootUrl: input.collection.rootUrl,
      normalizedRootUrl: normalizeUrlForKnowledge(input.collection.rootUrl),
      sourceType: "manual_section"
    });
    await store.replaceCollectionItems(collection.collectionId, items.map((item, index) => ({
      normalizedUrl: item.normalizedUrl,
      title: item.titleHint,
      source: item.source,
      orderIndex: index,
      depth: item.depth
    })));
    const job = await store.createBatchJob({
      collectionId: collection.collectionId,
      sourcePageUrl: input.sourcePageUrl,
      mode: input.mode,
      totalCount: items.length,
      items: items.map((item) => ({
        url: item.url,
        normalizedUrl: item.normalizedUrl,
        source: item.source,
        titleHint: item.titleHint
      })),
      options: input.options
    });

    const fullJob = await store.loadBatchJob(job.jobId);

    const run = runBatchJob(job.jobId, input.options ?? {}).finally(() => {
      activeBatchRuns.delete(run);
    });
    activeBatchRuns.add(run);
    return { ...fullJob, collectionId: collection.collectionId };
  });

  app.get("/api/batch/jobs/:jobId", async (request) => {
    const params = request.params as { jobId: string };
    return store.loadBatchJob(params.jobId);
  });

  app.post("/api/batch/jobs/:jobId/cancel", async (request) => {
    const params = request.params as { jobId: string };
    await store.updateBatchJobState(params.jobId, "cancelled");
    return store.loadBatchJob(params.jobId);
  });

  app.post("/api/batch/jobs/:jobId/retry", async (request) => {
    const params = request.params as { jobId: string };
    const resetCount = await store.resetFailedBatchItems(params.jobId);
    if (resetCount === 0) {
      return store.loadBatchJob(params.jobId);
    }
    await store.updateBatchJobState(params.jobId, "queued");
    const job = await store.loadBatchJob(params.jobId);
    void runBatchJob(params.jobId, { skipExisting: true, maxConcurrency: 3 });
    return { ...job, retryCount: resetCount };
  });

  return app;

  async function runBatchJob(jobId: string, options: { skipExisting?: boolean; maxConcurrency?: number }): Promise<void> {
    try {
      if (shuttingDown) return;
      await store.updateBatchJobState(jobId, "running");
      const concurrency = Math.min(Math.max(Math.trunc(options.maxConcurrency ?? 3) || 3, 1), 10);
      const pendingItems = await store.listPendingBatchItems(jobId);
      let cursor = 0;

      const worker = async () => {
        while (cursor < pendingItems.length) {
          if (shuttingDown) return;
          const item = pendingItems[cursor];
          cursor += 1;
          await processBatchItem(item, Boolean(options.skipExisting ?? true));
        }
      };

      await Promise.all(Array.from({ length: Math.min(concurrency, pendingItems.length) }, () => worker()));
      const completed = await store.loadBatchJob(jobId);
      if (completed.failed > 0) {
        await store.updateBatchJobState(jobId, "failed");
      } else if (completed.state !== "cancelled" && completed.state !== "succeeded") {
        await store.updateBatchJobState(jobId, "succeeded");
      }
    } catch (error) {
      await store.updateBatchJobState(jobId, "failed");
      app.log.error(error);
    }
  }

  async function processBatchItem(item: BatchJobItem, skipExisting: boolean): Promise<void> {
    if (shuttingDown) return;
    const lookupUrl = item.normalizedUrl ?? item.url;
    try {
      if (skipExisting) {
        const existing = await store.status(lookupUrl);
        if (existing && existing.state === "parsed") {
          await store.updateBatchItem({
            itemId: item.itemId,
            state: "skipped",
            normalizedUrl: lookupUrl,
            rawdocId: existing.activeRawdocId,
            docId: existing.activeDocId
          });
          return;
        }
      }

      await store.updateBatchItem({ itemId: item.itemId, state: "fetching", incrementAttempt: true });
      const resolved = await resolveKnowledgeCaptureInput({ inputMode: "server_fetch", url: item.url }, effectiveConfig);
      await store.updateBatchItem({ itemId: item.itemId, state: "parsing", normalizedUrl: resolved.normalizedUrl });
      const parsed = await parsePage(resolved);
      const markdown = documentToMarkdown(parsed.document);
      await store.updateBatchItem({ itemId: item.itemId, state: "saving", normalizedUrl: resolved.normalizedUrl });
      await store.save({
        normalizedUrl: resolved.normalizedUrl,
        html: resolved.html,
        rawdoc: parsed.rawdoc,
        document: parsed.document,
        markdown
      });
      await store.updateBatchItem({
        itemId: item.itemId,
        state: "saved",
        normalizedUrl: resolved.normalizedUrl,
        rawdocId: parsed.rawdoc.rawdoc_id,
        docId: parsed.document.doc_id
      });

      // Fix up collection membership when fetch followed a redirect
      // to a URL with a different normalizedUrl (e.g. cross-domain 302).
      // The collection member was inserted with the original URL's itemId,
      // but store.save() wrote to the redirected URL's itemId — leaving a
      // captured-but-empty member in the collection and the saved document
      // as an orphan standalone item.
      const originalNormalized = item.normalizedUrl ?? item.url;
      if (item.collectionId && resolved.normalizedUrl !== originalNormalized) {
        const oldMemberItemId = `url:sha256:${urlHash(originalNormalized)}`;
        const newMemberItemId = `url:sha256:${urlHash(resolved.normalizedUrl)}`;
        await store.updateCollectionMemberItem({
          collectionItemId: item.collectionId,
          oldMemberItemId,
          newMemberItemId
        });
      }
    } catch (error) {
      await store.updateBatchItem({
        itemId: item.itemId,
        state: "failed",
        errorCode: "batch_item_failed",
        errorMessage: error instanceof Error ? error.message : String(error)
      });
    }
  }
}

function resolvedInputFromCapture(rawdoc: RawDoc, html: string): ResolvedInput {
  const metadata = rawdoc.metadata ?? {};
  const normalizedUrl = typeof metadata.normalizedUrl === "string" ? metadata.normalizedUrl : rawdoc.source_uri;
  return {
    inputMode: metadata.inputMode === "server_fetch" ? "server_fetch" : "browser_html",
    url: typeof metadata.canonicalUrl === "string" ? metadata.canonicalUrl : rawdoc.source_uri,
    originalUrl: typeof metadata.originalUrl === "string" ? metadata.originalUrl : rawdoc.source_uri,
    canonicalUrl: typeof metadata.canonicalUrl === "string" ? metadata.canonicalUrl : undefined,
    fetchUrl: typeof metadata.fetchUrl === "string" ? metadata.fetchUrl : undefined,
    normalizedUrl,
    html,
    pageTitle: typeof metadata.pageTitle === "string"
      ? metadata.pageTitle
      : typeof metadata.title === "string"
        ? metadata.title
        : undefined,
    title: typeof metadata.title === "string" ? metadata.title : undefined,
    meta: isStringRecord(metadata.meta) ? metadata.meta : {},
    capturedAt: typeof metadata.capturedAt === "string" ? metadata.capturedAt : rawdoc.fetch_time,
    selectionHtml: typeof metadata.selectionHtml === "string" ? metadata.selectionHtml : undefined
  };
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return Boolean(
    value &&
      typeof value === "object" &&
      Object.values(value as Record<string, unknown>).every((item) => typeof item === "string")
  );
}

function defaultPathPrefix(pathname: string): string {
  const normalized = pathname.endsWith("/") ? pathname : pathname.slice(0, pathname.lastIndexOf("/") + 1);
  return normalized || "/";
}

function previewPayload(parsed: ParsedPage) {
  return {
    ...parsed,
    markdown: documentToMarkdown(parsed.document),
    candidatePreviews: parsed.candidatePreviews.map((candidate) => ({
      ...candidate,
      markdown: documentToMarkdown(candidate.document)
    }))
  };
}

function parseEpubImportRequest(contentType: string | undefined, body: unknown): {
  file: Buffer;
  sourceUri?: string;
  titleHint?: string;
  tags?: string[];
  category?: string;
  metadataOpf?: Buffer;
  cover?: { bytes: Buffer; filename?: string };
} {
  if (Buffer.isBuffer(body)) {
    if (contentType?.toLowerCase().startsWith("multipart/form-data")) {
      return parseMultipartEpub(contentType, body);
    }
    return { file: body };
  }

  if (body && typeof body === "object") {
    const record = body as Record<string, unknown>;
    const encoded = typeof record.fileBase64 === "string" ? record.fileBase64 : undefined;
    if (!encoded) {
      throw new Error("fileBase64 is required");
    }
    return {
      file: Buffer.from(encoded, "base64"),
      sourceUri: stringValue(record.sourceUri),
      titleHint: stringValue(record.titleHint),
      tags: stringArray(record.tags),
      category: stringValue(record.category),
      metadataOpf: bufferFromStringOrBase64(record.metadataOpf, record.metadataOpfBase64),
      cover: bufferFromBase64(record.coverBase64, stringValue(record.coverFilename))
    };
  }

  throw new Error("EPUB file is required");
}

function structuredImportTags(input: StructuredImportRequest): string[] {
  const tags = [...(input.tags ?? []), `platform:${input.platform}`]
    .map((tag) => tag.trim())
    .filter(Boolean);
  return [...new Set(tags)];
}

function structuredImportMetadata(input: StructuredImportRequest, canonicalUrl: string): Record<string, unknown> {
  const metadata = input.metadata ?? {};
  return {
    provider: input.provider,
    platform: input.platform,
    platformItemId: input.itemId,
    importMode: "structured",
    originalUrl: input.url,
    canonicalUrl,
    title: input.title,
    authors: input.authors ?? [],
    publishedAt: input.publishedAt ?? null,
    media: input.media ?? [],
    commentCount: input.comments?.length ?? 0,
    stats: metadata.stats ?? null,
    sourceMetadata: metadata
  };
}

function structuredImportMarkdown(input: StructuredImportRequest): string {
  const parts: string[] = [];
  const body = stripStructuredTitle(input.markdown.trim(), input.title);
  if (body) parts.push(body);

  const media = structuredMediaSection(input);
  if (media) parts.push(media);

  if (input.commentsMode === "append" && input.comments && input.comments.length > 0) {
    parts.push(structuredCommentsSection(input.comments));
  }

  return `${parts.join("\n\n").trimEnd()}\n`;
}

function stripStructuredTitle(markdown: string, title: string): string {
  const match = /^#\s+(.+?)\s*(?:\r?\n|$)/.exec(markdown);
  if (!match) return markdown;
  const normalize = (value: string) => value.replace(/\s+/g, " ").trim().toLowerCase();
  if (normalize(match[1]) !== normalize(title)) return markdown;
  return markdown.slice(match[0].length).replace(/^\s*\n/, "");
}

function structuredMediaSection(input: StructuredImportRequest): string | undefined {
  if (!input.media || input.media.length === 0) return undefined;
  const lines = ["## 媒体", ""];
  for (const item of input.media) {
    if (item.type === "image") {
      const alt = escapeStructuredLinkText(item.alt ?? item.caption ?? "image");
      lines.push(`![${alt}](${item.url})`, "");
      continue;
    }
    const label = item.caption ?? item.alt ?? item.type;
    lines.push(`- [${label}](${item.url})`);
  }
  return lines.join("\n").trimEnd();
}

function structuredCommentsSection(comments: StructuredImportRequest["comments"]): string {
  const lines = ["## 评论", ""];
  for (const comment of comments ?? []) {
    const meta = [comment.author?.trim() || "匿名", structuredDate(comment.createdAt), structuredLikes(comment.likes)]
      .filter(Boolean)
      .join(" · ");
    lines.push(`### ${meta}`, "", neutralizeStructuredText(comment.text), "");
    for (const reply of comment.replies ?? []) {
      const replyMeta = [reply.author?.trim() || "匿名", structuredDate(reply.createdAt), structuredLikes(reply.likes)]
        .filter(Boolean)
        .join(" · ");
      const replyBody = neutralizeStructuredText(reply.text)
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
      lines.push(`> **${replyMeta}**`, ">", replyBody, "");
    }
  }
  return lines.join("\n").trimEnd();
}

function structuredDate(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(value.trim());
  return match ? match[1] : value;
}

function structuredLikes(value: number | undefined): string | undefined {
  return typeof value === "number" ? `${value} 赞` : undefined;
}

function neutralizeStructuredText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/^(\s*)(#{1,6}\s)/, "$1\\$2").replace(/^(\s*)>/, "$1\\>"))
    .join("\n")
    .trim();
}

function escapeStructuredLinkText(value: string): string {
  return value.replace(/[[\]]/g, "\\$&");
}

function parseMarkdownImportRequest(contentType: string | undefined, body: unknown): {
  file: Buffer;
  fileName?: string;
  sourceUri?: string;
  relativePath?: string;
  tags?: string[];
  category?: string;
  assets: MarkdownAssetInput[];
} {
  if (Buffer.isBuffer(body)) {
    if (contentType?.toLowerCase().startsWith("multipart/form-data")) {
      return parseMultipartMarkdown(contentType, body);
    }
    return { file: body, assets: [] };
  }

  if (body && typeof body === "object") {
    const record = body as Record<string, unknown>;
    const encoded = typeof record.fileBase64 === "string" ? record.fileBase64 : undefined;
    if (!encoded) {
      throw new Error("fileBase64 is required");
    }
    return {
      file: Buffer.from(encoded, "base64"),
      fileName: stringValue(record.fileName),
      sourceUri: stringValue(record.sourceUri),
      relativePath: stringValue(record.relativePath),
      tags: stringArray(record.tags),
      category: stringValue(record.category),
      assets: []
    };
  }

  throw new Error("Markdown file is required");
}

function parseMultipartMarkdown(contentType: string, body: Buffer): {
  file: Buffer;
  fileName?: string;
  sourceUri?: string;
  relativePath?: string;
  tags?: string[];
  category?: string;
  assets: MarkdownAssetInput[];
} {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];
  if (!boundary) {
    throw new Error("multipart boundary is required");
  }

  const delimiter = `--${boundary}`;
  const raw = body.toString("binary");
  let file: Buffer | undefined;
  let fileName: string | undefined;
  let sourceUri: string | undefined;
  let relativePath: string | undefined;
  let tags: string[] | undefined;
  let category: string | undefined;
  const assets: MarkdownAssetInput[] = [];
  const assetPaths: string[] = [];

  for (const part of raw.split(delimiter)) {
    if (!part || part === "--\r\n" || part === "--") continue;
    const trimmed = part.replace(/^\r\n/, "").replace(/\r\n--$/, "");
    const separator = trimmed.indexOf("\r\n\r\n");
    if (separator < 0) continue;
    const headerText = trimmed.slice(0, separator);
    const dataText = trimmed.slice(separator + 4).replace(/\r\n$/, "");
    const name = /name="([^"]+)"/i.exec(headerText)?.[1];
    if (!name) continue;
    const bytes = Buffer.from(dataText, "binary");
    if (name === "file") {
      file = bytes;
      fileName = multipartFilename(headerText);
    } else if (name === "asset") {
      assets.push({ bytes, filename: multipartFilename(headerText) });
    } else {
      const value = bytes.toString("utf8").trim();
      if (name === "sourceUri") sourceUri = value || undefined;
      if (name === "relativePath") relativePath = value || undefined;
      if (name === "tags") tags = value ? value.split(",").map((item) => item.trim()).filter(Boolean) : [];
      if (name === "category") category = value || undefined;
      if (name === "assetPath") assetPaths.push(value);
    }
  }

  if (!file) throw new Error("multipart field file is required");
  for (let index = 0; index < assets.length; index += 1) {
    assets[index].filename = assetPaths[index] || assets[index].filename;
  }
  return { file, fileName, sourceUri, relativePath, tags, category, assets };
}

function parseMultipartEpub(contentType: string, body: Buffer): {
  file: Buffer;
  sourceUri?: string;
  titleHint?: string;
  tags?: string[];
  category?: string;
  metadataOpf?: Buffer;
  cover?: { bytes: Buffer; filename?: string };
} {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];
  if (!boundary) {
    throw new Error("multipart boundary is required");
  }

  const delimiter = `--${boundary}`;
  const raw = body.toString("binary");
  const result: {
    file?: Buffer;
    sourceUri?: string;
    titleHint?: string;
    tags?: string[];
    category?: string;
    metadataOpf?: Buffer;
    cover?: { bytes: Buffer; filename?: string };
  } = {};

  for (const part of raw.split(delimiter)) {
    if (!part || part === "--\r\n" || part === "--") {
      continue;
    }
    const trimmed = part.replace(/^\r\n/, "").replace(/\r\n--$/, "");
    const separator = trimmed.indexOf("\r\n\r\n");
    if (separator < 0) {
      continue;
    }
    const headerText = trimmed.slice(0, separator);
    const dataText = trimmed.slice(separator + 4).replace(/\r\n$/, "");
    const name = /name="([^"]+)"/i.exec(headerText)?.[1];
    if (!name) {
      continue;
    }
    if (name === "file") {
      result.file = Buffer.from(dataText, "binary");
      continue;
    }
    if (name === "metadataOpf") {
      result.metadataOpf = Buffer.from(dataText, "binary");
      continue;
    }
    if (name === "cover") {
      result.cover = {
        bytes: Buffer.from(dataText, "binary"),
        filename: multipartFilename(headerText)
      };
      continue;
    }
    const value = Buffer.from(dataText, "binary").toString("utf8").trim();
    if (name === "sourceUri") {
      result.sourceUri = value;
    } else if (name === "titleHint") {
      result.titleHint = value;
    } else if (name === "tags") {
      result.tags = value ? value.split(",").map((item) => item.trim()).filter(Boolean) : [];
    } else if (name === "category") {
      result.category = value || undefined;
    }
  }

  if (!result.file) {
    throw new Error("multipart field file is required");
  }
  return {
    file: result.file,
    sourceUri: result.sourceUri,
    titleHint: result.titleHint,
    tags: result.tags,
    category: result.category,
    metadataOpf: result.metadataOpf,
    cover: result.cover
  };
}

function bufferFromStringOrBase64(value: unknown, base64: unknown): Buffer | undefined {
  if (typeof value === "string") {
    return Buffer.from(value, "utf8");
  }
  if (typeof base64 === "string" && base64.trim()) {
    return Buffer.from(base64, "base64");
  }
  return undefined;
}

function bufferFromBase64(base64: unknown, filename?: string): { bytes: Buffer; filename?: string } | undefined {
  if (typeof base64 !== "string" || !base64.trim()) {
    return undefined;
  }
  return {
    bytes: Buffer.from(base64, "base64"),
    filename
  };
}

function multipartFilename(headerText: string): string | undefined {
  return /filename="([^"]+)"/i.exec(headerText)?.[1];
}

function calibreMetadataFromRawdoc(rawdoc: RawDoc): CalibreMetadata | undefined {
  const value = rawdoc.metadata?.calibre;
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  return {
    id: stringValue(record.id),
    uuid: stringValue(record.uuid),
    isbn: stringValue(record.isbn),
    douban: stringValue(record.douban),
    title: stringValue(record.title),
    titleSort: stringValue(record.titleSort),
    creators: stringArray(record.creators) ?? [],
    publisher: stringValue(record.publisher),
    publishedAt: stringValue(record.publishedAt),
    language: stringValue(record.language),
    subjects: stringArray(record.subjects) ?? [],
    description: stringValue(record.description),
    pages: numberValue(record.pages),
    wordCount: numberValue(record.wordCount),
    userMetadata: isObjectRecord(record.userMetadata) ? record.userMetadata : undefined
  };
}

async function saveGitHubMarkdownDocument(
  store: KnowledgeStore,
  fetched: GitHubMarkdownFetchResult,
  sourceDocument: GitHubMarkdownDocument,
  tags?: string[],
  checkedAt?: string,
  category?: string
): Promise<{
  knowledgeItem: KnowledgeItem;
  rawdoc: RawDoc;
  document: KnowledgeDocument;
  markdown: string;
  paths: { rawContentPath: string; rawdocPath: string; documentPath: string; markdownPath: string };
  warnings: string[];
}> {
  const itemId = githubItemId(fetched.owner, fetched.repo, fetched.ref, sourceDocument.path);
  const sourceKey = githubSourceKey(fetched.owner, fetched.repo, fetched.ref, sourceDocument.path);
  const sourceUri = githubBlobUrl(fetched.owner, fetched.repo, fetched.commitSha, sourceDocument.path);
  const remoteAssets = githubRemoteAssetsForItem(itemId, fetched, sourceDocument.assets);
  const parsed = await parseMarkdown(sourceDocument.content, {
    sourceUri,
    relativePath: sourceDocument.path,
    tags,
    remoteAssets: remoteAssets.inputs
  });
  try {
    const syncedAt = checkedAt ?? parsed.rawdoc.fetch_time;
    const rawdoc: RawDoc = {
      ...parsed.rawdoc,
      metadata: {
        ...parsed.rawdoc.metadata,
        provider: "github",
        private: fetched.private,
        owner: fetched.owner,
        repo: fetched.repo,
        ref: fetched.ref,
        commitSha: fetched.commitSha,
        blobSha: sourceDocument.blobSha,
        path: sourceDocument.path,
        sourceKey,
        lastSyncedAt: syncedAt,
        lastCheckedAt: syncedAt,
        syncStatus: "synced",
        assets: remoteAssets.metadata
      }
    };
    const markdown = documentToMarkdown(parsed.document);
    const result = await store.saveImportItem({
      itemId,
      sourceType: "markdown",
      sourceUri,
      rawdocId: parsed.rawdoc.rawdoc_id,
      rawdoc,
      rawContentPath: sourceDocument.content,
      document: parsed.document,
      markdown,
      pageTitle: parsed.document.meta.title,
      language: parsed.document.meta.language,
      creators: parsed.document.meta.authors,
      tags: parsed.document.meta.tags,
      identityHash: sourceKey,
      content: sourceDocument.content,
      contentExt: "md",
      category
    });
    return {
      knowledgeItem: result.knowledgeItem,
      rawdoc,
      document: result.document,
      markdown: result.markdown,
      paths: result.paths,
      warnings: [...sourceDocument.warnings, ...parsed.warnings]
    };
  } finally {
    await parsed.cleanup();
  }
}

function githubScanResponse(fetched: GitHubMarkdownFetchResult): GitHubMarkdownScanResponse {
  return {
    owner: fetched.owner,
    repo: fetched.repo,
    ref: fetched.ref,
    path: fetched.path,
    commitSha: fetched.commitSha,
    private: fetched.private,
    files: fetched.documents.map((document) => ({
      path: document.path,
      blobSha: document.blobSha,
      size: document.size,
      referencedAssetCount: document.assets.reduce((sum, asset) => sum + asset.sourceReferences.length, 0),
      assets: document.assets.map((asset) => ({
        path: asset.path,
        ...(asset.blobSha ? { blobSha: asset.blobSha } : {}),
        ...(asset.size != null ? { size: asset.size } : {}),
        mediaType: asset.mediaType,
        delivery: fetched.private ? "proxy" as const : "raw" as const
      })),
      warnings: document.warnings
    })),
    warnings: fetched.warnings
  };
}

function githubSourceFromRawdoc(metadata: Record<string, unknown> | undefined): {
  owner: string;
  repo: string;
  ref: string;
  path: string;
  commitSha: string;
  blobSha: string;
  private?: boolean;
} | undefined {
  if (metadata?.provider !== "github") return undefined;
  const owner = stringValue(metadata.owner);
  const repo = stringValue(metadata.repo);
  const ref = stringValue(metadata.ref);
  const path = stringValue(metadata.path);
  const commitSha = stringValue(metadata.commitSha);
  const blobSha = stringValue(metadata.blobSha);
  if (!owner || !repo || !ref || !path || !commitSha || !blobSha) return undefined;
  return {
    owner,
    repo,
    ref,
    path,
    commitSha,
    blobSha,
    ...(typeof metadata.private === "boolean" ? { private: metadata.private } : {})
  };
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

async function loadStoredMarkdownAssets(
  store: KnowledgeStore,
  document: KnowledgeDocument | undefined
): Promise<MarkdownAssetInput[]> {
  if (!document) return [];
  const assets: MarkdownAssetInput[] = [];
  const seen = new Set<string>();
  for (const section of document.sections) {
    for (const asset of section.assets ?? []) {
      const relativePath = asset.relative_path;
      if (!relativePath || !asset.asset_id || seen.has(relativePath)) continue;
      seen.add(relativePath);
      try {
        const stored = await store.loadAsset(asset.asset_id);
        assets.push({ bytes: stored.bytes, filename: relativePath });
      } catch {
        // A missing old asset is reported by the Markdown parser on reparse.
      }
    }
  }
  return assets;
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.map(String).map((item) => item.trim()).filter(Boolean);
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isAllowedCorsOrigin(origin: string | undefined): boolean {
  if (!origin) {
    return true;
  }
  if (origin.startsWith("chrome-extension://")) {
    return true;
  }

  try {
    const url = new URL(origin);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1")
    );
  } catch {
    return false;
  }
}

function isClientInputError(message: string): boolean {
  return [
    "server_fetch does not support file://",
    "Expected HTML",
    "candidateId",
    "too large",
    "Timed out fetching",
    "Path escapes knowledge store",
    "Unsafe relative path",
    "unsupported_file_type",
    "resource_root_markdown_required",
    "pandoc_missing",
    "parse_failed",
    "EPUB file is required",
    "fileBase64 is required",
    "multipart",
    "Knowledge item does not exist",
    "Document does not exist",
    "Asset does not exist",
    "reparse currently supports epub items only",
    "GitHub refresh is only supported",
    "GitHub asset is not available",
    "GitHub asset does not exist",
    "GitHub asset metadata is incomplete",
    "store clear confirmation is required",
    "store parsed-results clear confirmation is required"
  ].some((needle) => message.includes(needle));
}

function isBodyTooLargeError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      (error as { code?: unknown }).code === "FST_ERR_CTP_BODY_TOO_LARGE"
  );
}

function formatBytes(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  if (Number.isInteger(mib)) {
    return `${mib} MiB`;
  }
  return `${bytes} bytes`;
}

function githubErrorMessage(code: string): string {
  switch (code) {
    case "github_access_denied":
      return "GitHub repository is unavailable or access was denied.";
    case "github_rate_limited":
      return "GitHub API rate limit exceeded.";
    case "github_timeout":
      return "GitHub request timed out.";
    case "github_unavailable":
      return "GitHub API is temporarily unavailable.";
    case "github_content_too_large":
    case "github_markdown_limit_exceeded":
    case "github_asset_too_large":
      return "GitHub content exceeds the configured size limit.";
    case "github_file_limit_exceeded":
      return "GitHub path contains too many Markdown files.";
    case "github_asset_reference_limit_exceeded":
      return "GitHub Markdown contains too many image references.";
    case "github_no_markdown_files":
      return "The requested GitHub path contains no Markdown file.";
    case "github_invalid_request":
    case "github_invalid_repository":
    case "github_invalid_ref":
    case "github_invalid_path":
      return "GitHub owner, repository, ref, and path are invalid.";
    default:
      return "GitHub import failed.";
  }
}
