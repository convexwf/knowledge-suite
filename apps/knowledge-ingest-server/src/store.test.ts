import { DatabaseSync } from "node:sqlite";
import { readdirSync } from "node:fs";
import { access, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KnowledgeDocument, RawDoc } from "@uknowledge/knowledge-schema";
import { normalizeVector, type KnowledgeEmbedder } from "./embeddings/index.js";
import { KnowledgeStore, type TranslationPartInput } from "./store.js";

describe("KnowledgeStore", () => {
  let storeRoot: string;

  beforeEach(async () => {
    storeRoot = await mkdtemp(join(tmpdir(), "knowledge-store-test-"));
  });

  afterEach(async () => {
    await rm(storeRoot, { recursive: true, force: true });
  });

  it("stores UUID-named objects and points a URL to the newest parsed result", async () => {
    const store = new KnowledgeStore(storeRoot);
    const first = fixture("11111111-1111-4111-8111-111111111111", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "First Title");
    const second = fixture(
      "22222222-2222-4222-8222-222222222222",
      "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      "Second Title",
      "Second Title - Example Site"
    );

    const firstPaths = await store.save(first);
    expectStoreSchema(storeRoot);
    expect(firstPaths).toEqual({
      rawHtmlPath: "rawdocs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.html",
      rawdocPath: "rawdocs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.json",
      documentPath: "documents/11111111-1111-4111-8111-111111111111.json",
      markdownPath: "markdown/11111111-1111-4111-8111-111111111111.md"
    });
    await expect(access(join(storeRoot, firstPaths.documentPath))).resolves.toBeUndefined();
    const rawdocJson = JSON.parse(await readFile(join(storeRoot, firstPaths.rawdocPath), "utf8"));
    const documentJson = JSON.parse(await readFile(join(storeRoot, firstPaths.documentPath), "utf8"));
    expect(rawdocJson).not.toHaveProperty("storage_path");
    expect(documentJson.meta.source).not.toHaveProperty("path");

    const secondPaths = await store.save(second);
    expect(tableCount(storeRoot, "items")).toBe(1);
    expect(tableCount(storeRoot, "documents")).toBe(1);
    expect(tableCount(storeRoot, "rawdocs")).toBe(1);
    expect(tableCount(storeRoot, "chunks")).toBeGreaterThan(0);
    await expect(access(join(storeRoot, firstPaths.documentPath))).rejects.toThrow();
    await expect(access(join(storeRoot, firstPaths.markdownPath))).rejects.toThrow();
    await expect(access(join(storeRoot, firstPaths.rawHtmlPath))).rejects.toThrow();
    await expect(access(join(storeRoot, firstPaths.rawdocPath))).rejects.toThrow();
    await expect(access(join(storeRoot, secondPaths.documentPath))).resolves.toBeUndefined();

    const status = await store.status("https://example.com/article?utm_source=x");
    expect(status).toMatchObject({
      itemId: expect.stringMatching(/^url:sha256:/),
      sourceType: "url",
      normalizedUrl: "https://example.com/article",
      state: "parsed",
      title: "Second Title - Example Site",
      pageTitle: "Second Title - Example Site",
      contentTitle: "Second Title",
      displayTitle: "Second Title - Example Site",
      activeDocId: second.document.doc_id,
      activeRawdocId: second.rawdoc.rawdoc_id
    });
    expect(status.createdAt).toEqual(expect.any(String));
    expect(status.updatedAt).toEqual(expect.any(String));
    expect(status.parsedAt).toEqual(expect.any(String));

    const list = await store.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      itemId: expect.stringMatching(/^url:sha256:/),
      sourceType: "url",
      normalizedUrl: "https://example.com/article",
      state: "parsed",
      title: "Second Title - Example Site",
      pageTitle: "Second Title - Example Site",
      contentTitle: "Second Title",
      displayTitle: "Second Title - Example Site",
      activeDocId: second.document.doc_id,
      activeRawdocId: second.rawdoc.rawdoc_id
    });

    store.close();
  });

  it("persists reading progress without changing item timestamps", async () => {
    const store = new KnowledgeStore(storeRoot);
    const saved = fixture("12121212-1212-4121-8121-121212121212", "abababab-abab-4aba-8bab-abababababab", "Progress title");
    await store.save(saved);
    const itemId = (await store.status(saved.normalizedUrl)).itemId;

    const before = await store.loadItem(itemId);
    expect(before?.readingProgress).toBeNull();

    await expect(store.updateReadingProgress(itemId, "section-2", 0)).resolves.toMatchObject({
      status: "updated",
      itemId,
      progress: {
        schemaVersion: 1,
        sectionId: "section-2",
        revision: 1
      }
    });
    const after = await store.loadItem(itemId);
    expect(after?.readingProgress?.sectionId).toBe("section-2");
    expect(after?.updatedAt).toBe(before?.updatedAt);
    expect(after?.parsedAt).toBe(before?.parsedAt);

    await store.updateReadingProgress(itemId, null, 1);
    expect((await store.loadItem(itemId))?.readingProgress).toMatchObject({
      sectionId: null,
      revision: 2
    });
    await expect(store.updateReadingProgress("missing-item", "section-2", 0)).resolves.toBeUndefined();
    store.close();
  });

  it("reopens the main database after its file is atomically replaced", async () => {
    const store = new KnowledgeStore(storeRoot);
    const saved = fixture("13131313-1313-4131-8131-131313131313", "cdcdcdcd-cdcd-4cdc-8dcd-cdcdcdcdcdcd", "Replacement title");
    await store.save(saved);
    const itemId = (await store.status(saved.normalizedUrl)).itemId;

    const databasePath = join(storeRoot, "index.sqlite3");
    const replacementPath = `${databasePath}.replacement`;
    await copyFile(databasePath, replacementPath);
    await rename(replacementPath, databasePath);

    await expect(store.updateReadingProgress(itemId, "section-after-replace", 0)).resolves.toMatchObject({
      status: "updated",
      progress: { sectionId: "section-after-replace", revision: 1 }
    });
    await expect(store.loadReadingProgress(itemId)).resolves.toMatchObject({
      progress: { sectionId: "section-after-replace", revision: 1 }
    });
    await store.close();
  });

  it("round-trips todo annotations with status", async () => {
    const store = new KnowledgeStore(storeRoot);
    const item = fixture("88888888-8888-4888-8888-888888888888", "88888888-bbbb-4bbb-8bbb-888888888888", "Todo Title");
    await store.save(item);
    const todo = {
      type: "todo" as const,
      annotation_id: "todo-1",
      doc_id: item.document.doc_id,
      section_id: "section-1",
      note: "Revisit this section",
      text_ref: "quoted passage",
      status: "open" as const,
      created_at: "2026-12-09T00:00:00.000Z",
      updated_at: "2026-12-09T00:00:00.000Z"
    };
    await expect(store.saveAnnotation(item.document.doc_id, todo)).resolves.toBe(true);
    const loaded = await store.loadAnnotations(item.document.doc_id);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toMatchObject({
      type: "todo",
      note: "Revisit this section",
      text_ref: "quoted passage",
      status: "open"
    });
    // The API returns schema-conformant annotations: the SQLite 0/1 flag must not leak
    // through as a number, otherwise saving an edited annotation fails validation.
    expect(loaded[0]).not.toHaveProperty("orphaned");

    await expect(store.saveAnnotation(item.document.doc_id, {
      ...todo,
      status: "done",
      updated_at: "2026-12-09T01:00:00.000Z"
    })).resolves.toBe(true);
    const updated = await store.loadAnnotations(item.document.doc_id);
    expect(updated[0]).toMatchObject({ status: "done" });
    store.close();
  });

  it("rejects an older schema without applying an automatic migration", async () => {
    const initial = new KnowledgeStore(storeRoot);
    await initial.list();
    initial.close();

    const database = new DatabaseSync(join(storeRoot, "index.sqlite3"));
    database.exec("PRAGMA user_version = 13;");
    database.close();

    const outdated = new KnowledgeStore(storeRoot);
    await expect(outdated.list()).rejects.toThrow(
      "Unsupported store schema version 13; expected 22"
    );
    await outdated.close();

    const unchangedDatabase = new DatabaseSync(join(storeRoot, "index.sqlite3"));
    try {
      const columns = unchangedDatabase.prepare("PRAGMA table_info(items)").all() as Array<{ name: string }>;
      expect(columns.map((column) => column.name)).toContain("reading_progress_json");
      expect(columns.map((column) => column.name)).not.toContain("reading_section_id");
      expect((unchangedDatabase.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(13);
    } finally {
      unchangedDatabase.close();
    }
  });

  it("migrates a v20 store by adding the annotation status column", async () => {
    const initial = new KnowledgeStore(storeRoot);
    await initial.list();
    initial.close();

    const database = new DatabaseSync(join(storeRoot, "index.sqlite3"));
    database.exec("ALTER TABLE annotations DROP COLUMN status;");
    database.exec("PRAGMA user_version = 20;");
    database.close();

    const migrated = new KnowledgeStore(storeRoot);
    await migrated.list();
    migrated.close();

    const check = new DatabaseSync(join(storeRoot, "index.sqlite3"));
    try {
      const columns = check.prepare("PRAGMA table_info(annotations)").all() as Array<{ name: string }>;
      expect(columns.map((column) => column.name)).toContain("status");
      const tables = check.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
      expect(tables.map((table) => table.name)).toEqual(expect.arrayContaining(["translations", "translation_parts"]));
      expect((check.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(22);
    } finally {
      check.close();
    }
  });

  it("migrates a v21 store by adding the translation tables", async () => {
    const initial = new KnowledgeStore(storeRoot);
    await initial.list();
    await initial.close();

    const database = new DatabaseSync(join(storeRoot, "index.sqlite3"));
    database.exec("DROP TABLE translation_parts;");
    database.exec("DROP TABLE translations;");
    database.exec("PRAGMA user_version = 21;");
    database.close();

    const migrated = new KnowledgeStore(storeRoot);
    await migrated.list();
    await migrated.close();

    const check = new DatabaseSync(join(storeRoot, "index.sqlite3"));
    try {
      const tables = check.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
      expect(tables.map((table) => table.name)).toEqual(expect.arrayContaining(["translations", "translation_parts"]));
      expect((check.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(22);
    } finally {
      check.close();
    }
  });

  it("rejects stores newer than the current schema", async () => {
    const initial = new KnowledgeStore(storeRoot);
    await initial.list();
    await initial.close();

    const database = new DatabaseSync(join(storeRoot, "index.sqlite3"));
    database.exec("PRAGMA user_version = 23;");
    database.close();

    const outdated = new KnowledgeStore(storeRoot);
    await expect(outdated.list()).rejects.toThrow("Unsupported store schema version 23; expected 22");
    await outdated.close();
  });

  it("persists translation plans, counts, stale migration, and human content", async () => {
    const store = new KnowledgeStore(storeRoot);
    await store.ensure();
    const part: TranslationPartInput = {
      partId: "tp-1",
      translationId: "tr-1",
      docId: "doc-1",
      targetLang: "zh-cn",
      partIndex: 0,
      scopeSectionId: "s-h",
      startSectionId: "s-p",
      endSectionId: "s-p",
      startSectionIndex: 1,
      endSectionIndex: 1,
      sectionIds: ["s-p"],
      sourceHash: "hash-1",
      sourceChars: 100,
      sourceLang: "en",
      content: { v: 1, blocks: [{ k: "p", t: "第一版" }] },
      status: "done",
      origin: "human"
    };
    await store.upsertTranslation({
      translationId: "tr-1",
      docId: "doc-1",
      itemId: "item-1",
      targetLang: "zh-cn",
      sourceLang: "en",
      model: "fake",
      promptVersion: "tr-v2",
      planHash: "plan-1",
      unitCount: 1,
      status: "done"
    });
    await store.replaceTranslationParts("tr-1", [part]);

    const first = await store.loadTranslation("doc-1", "zh-cn");
    expect(first).toMatchObject({ translation_id: "tr-1", target_lang: "zh-cn", status: "done" });
    expect(await store.translationPartCounts("tr-1")).toMatchObject({ total: 1, done: 1, pending: 0 });

    await store.replaceTranslationParts("tr-1", [{
      ...part,
      content: null,
      status: "pending",
      origin: "ai"
    }]);
    const preserved = await store.loadTranslationParts("doc-1", "zh-cn");
    expect(preserved[0]).toMatchObject({ origin: "human", status: "done" });
    expect(JSON.parse(preserved[0].content ?? "null")).toEqual({ v: 1, blocks: [{ k: "p", t: "第一版" }] });

    expect(await store.migrateTranslations("doc-1", "doc-2")).toBe(1);
    const migrated = await store.loadTranslation("doc-2", "zh-cn");
    expect(migrated).toMatchObject({ doc_id: "doc-2", status: "stale" });
    expect((await store.loadTranslationParts("doc-2", "zh-cn"))[0].status).toBe("stale");

    expect(await store.deleteTranslation("doc-2", "zh-cn")).toBe(true);
    expect(await store.loadTranslation("doc-2", "zh-cn")).toBeUndefined();
    await store.close();
  });

  it("clears translation rows with the rest of the store", async () => {
    const store = new KnowledgeStore(storeRoot);
    await store.ensure();
    await store.upsertTranslation({
      translationId: "tr-clear",
      docId: "doc-clear",
      itemId: "item-clear",
      targetLang: "zh-cn",
      sourceLang: "en",
      model: "fake",
      promptVersion: "tr-v2",
      planHash: "plan",
      unitCount: 0,
      status: "planned"
    });
    await store.clearAllRows();
    expect(await store.loadTranslation("doc-clear", "zh-cn")).toBeUndefined();
    await store.close();
  });

  it("rejects an unsupported search shard schema instead of rebuilding it", async () => {
    const initial = new KnowledgeStore(storeRoot);
    await initial.list();
    await initial.close();

    const shardPath = searchShardPaths(storeRoot)[0];
    expect(shardPath).toBeDefined();
    const shard = new DatabaseSync(shardPath!);
    shard.exec("PRAGMA user_version = 2;");
    shard.close();

    const outdated = new KnowledgeStore(storeRoot);
    await expect(outdated.list()).rejects.toThrow(
      "Unsupported search shard schema version 2; expected 1"
    );
    await outdated.close();

    const unchangedShard = new DatabaseSync(shardPath!);
    try {
      expect((unchangedShard.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(2);
    } finally {
      unchangedShard.close();
    }
  });

  it("remove deletes only derived artifacts and keeps the raw capture for reparse", async () => {
    const store = new KnowledgeStore(storeRoot);
    const savedItem = fixture("33333333-3333-4333-8333-333333333333", "cccccccc-cccc-4ccc-8ccc-cccccccccccc", "Captured Title");

    const paths = await store.save(savedItem);
    expect(tableCount(storeRoot, "items")).toBe(1);
    expect(tableCount(storeRoot, "documents")).toBe(1);
    expect(tableCount(storeRoot, "rawdocs")).toBe(1);
    expect(tableCount(storeRoot, "chunks")).toBeGreaterThan(0);

    const result = await store.deleteByUrl(savedItem.normalizedUrl, "remove");

    expect(result).toMatchObject({
      deleted: true,
      mode: "remove",
      previousState: "parsed",
      currentState: "captured",
      removedDocId: savedItem.document.doc_id
    });
    expect(result.deletedFiles).toEqual(
      expect.arrayContaining([paths.documentPath, paths.markdownPath])
    );
    expect(tableCount(storeRoot, "items")).toBe(1);
    expect(tableCount(storeRoot, "documents")).toBe(0);
    expect(tableCount(storeRoot, "rawdocs")).toBe(1);
    expect(tableCount(storeRoot, "chunks")).toBe(0);
    await expect(access(join(storeRoot, paths.documentPath))).rejects.toThrow();
    await expect(access(join(storeRoot, paths.markdownPath))).rejects.toThrow();
    await expect(access(join(storeRoot, paths.rawHtmlPath))).resolves.toBeUndefined();
    await expect(access(join(storeRoot, paths.rawdocPath))).resolves.toBeUndefined();

    const status = await store.status(savedItem.normalizedUrl);
    expect(status).toMatchObject({
      itemId: expect.stringMatching(/^url:sha256:/),
      state: "captured",
      activeRawdocId: savedItem.rawdoc.rawdoc_id
    });
    expect(status?.activeDocId).toBeUndefined();
    expect(status?.parsedAt).toBeUndefined();

    const capture = await store.loadCaptureByUrl(savedItem.normalizedUrl);
    expect(capture.html).toContain("Captured Title");
    expect(capture.rawdoc.rawdoc_id).toBe(savedItem.rawdoc.rawdoc_id);

    store.close();
  });

  it("purge deletes item rows, capture rows, and all capture files", async () => {
    const store = new KnowledgeStore(storeRoot);
    const savedItem = fixture("44444444-4444-4444-8444-444444444444", "dddddddd-dddd-4ddd-8ddd-dddddddddddd", "Purge Title");
    const paths = await store.save(savedItem);

    const removed = await store.deleteByUrl(savedItem.normalizedUrl, "remove");
    expect(removed.currentState).toBe("captured");

    const purged = await store.deleteByUrl(savedItem.normalizedUrl, "purge");

    expect(purged).toMatchObject({
      deleted: true,
      mode: "purge",
      previousState: "captured",
      currentState: "empty",
      removedRawdocId: savedItem.rawdoc.rawdoc_id
    });
    expect(purged.deletedFiles).toEqual([
      paths.rawHtmlPath,
      paths.rawdocPath
    ]);
    expect(tableCount(storeRoot, "items")).toBe(0);
    expect(tableCount(storeRoot, "documents")).toBe(0);
    expect(tableCount(storeRoot, "rawdocs")).toBe(0);
    expect(tableCount(storeRoot, "chunks")).toBe(0);
    await expect(access(join(storeRoot, paths.rawHtmlPath))).rejects.toThrow();
    await expect(access(join(storeRoot, paths.rawdocPath))).rejects.toThrow();

    store.close();
  });

  it("purge deletes imported EPUB assets with derived artifacts", async () => {
    const store = new KnowledgeStore(storeRoot);
    const coverPath = join(storeRoot, "cover.jpg");
    await writeFile(coverPath, "cover bytes");

    const rawdoc: RawDoc = {
      rawdoc_id: "55555555-5555-4555-8555-555555555555",
      source_type: "epub",
      source_uri: "file:///books/example.epub",
      fetch_time: "2026-05-12T00:00:00.000Z",
      content_type: "application/epub+zip",
      content_length: 10,
      metadata: {
        parserMethod: "pandoc_epub",
        parserProfile: "epub"
      }
    };
    const document: KnowledgeDocument = {
      doc_id: "66666666-6666-4666-8666-666666666666",
      meta: {
        title: "Imported EPUB",
        source: {
          type: "epub",
          url: rawdoc.source_uri,
          rawdoc_id: rawdoc.rawdoc_id
        },
        authors: ["Ada"],
        ingested_at: "2026-05-12T00:00:00.000Z",
        parser_version: "knowledge-ingest-server/epub-0.1:pandoc_epub"
      },
      sections: [
        {
          section_id: "cover",
          type: "figure",
          assets: [{ path: coverPath, caption: "Cover" }]
        },
        {
          section_id: "body",
          type: "paragraph",
          content: "Imported EPUB content."
        }
      ]
    };

    const documentWithAssets = await store.prepareDocumentAssets(document);
    const assetPath = documentWithAssets.sections[0].assets?.[0].path;
    expect(assetPath).toMatch(/^assets\/[a-f0-9]+\.jpg$/);
    expect(documentWithAssets.meta.cover_asset_id).toBe(documentWithAssets.sections[0].assets?.[0].asset_id);
    expect(documentWithAssets.meta.statistics).toMatchObject({
      sectionCount: 2,
      figureCount: 1,
      imageCount: 1,
      assetCount: 1,
      paragraphCount: 1
    });
    await store.saveImportItem({
      itemId: "epub:sha256:555555",
      sourceType: "epub",
      sourceUri: rawdoc.source_uri,
      rawdocId: rawdoc.rawdoc_id,
      identityHash: "555555",
      rawContentPath: "rawdocs/55555555-5555-4555-8555-555555555555.epub",
      content: Buffer.from("epub bytes"),
      rawdoc,
      document: documentWithAssets,
      markdown: "# Imported EPUB\n\n![Cover](" + assetPath + ")\n",
      contentExt: "epub",
      epubMetadata: { title: "Imported EPUB", coverAssetId: documentWithAssets.sections[0].assets?.[0].asset_id }
    });
    await expect(access(join(storeRoot, assetPath!))).resolves.toBeUndefined();

    const purged = await store.deleteItem("epub:sha256:555555", "purge");

    await expect(access(join(storeRoot, assetPath!))).rejects.toThrow();
    expect(tableCount(storeRoot, "items")).toBe(0);
    expect(tableCount(storeRoot, "epub_metadata")).toBe(0);

    store.close();
  });

  it("scans and clears the whole local store", async () => {
    const store = new KnowledgeStore(storeRoot);
    const savedItem = fixture("77777777-7777-4777-8777-777777777777", "77777777-aaaa-4aaa-8aaa-777777777777", "Clear Title");
    const paths = await store.save(savedItem);

    const scan = await store.scanMaintenance();
    expect(scan.totals.rows).toBeGreaterThanOrEqual(4);
    expect(scan.totals.contentFiles).toBe(5);
    expect(scan.tables.webItems).toBe(1);
    expect(scan.tables.rawdocs).toBe(1);
    expect(scan.tables.documents).toBe(1);
    expect(scan.tables.chunks).toBeGreaterThan(0);
    expect(scan.files).toMatchObject({
      rawdocs: 2,
      documents: 1,
      outlines: 1,
      markdown: 1
    });

    const cleared = await store.clearAll();
    expect(cleared.cleared).toBe(true);
    expect(cleared.before.totals.contentFiles).toBe(5);
    expect(cleared.after.totals.rows).toBe(0);
    expect(cleared.after.totals.contentFiles).toBe(0);
    expect(tableCount(storeRoot, "items")).toBe(0);
    expect(tableCount(storeRoot, "rawdocs")).toBe(0);
    expect(tableCount(storeRoot, "documents")).toBe(0);
    expect(tableCount(storeRoot, "chunks")).toBe(0);
    await expect(access(join(storeRoot, paths.rawHtmlPath))).rejects.toThrow();
    await expect(access(join(storeRoot, paths.rawdocPath))).rejects.toThrow();
    await expect(access(join(storeRoot, paths.documentPath))).rejects.toThrow();
    await expect(access(join(storeRoot, paths.markdownPath))).rejects.toThrow();
    await expect(store.status(savedItem.normalizedUrl)).resolves.toBeNull();

    store.close();
  });

  it("clears parsed results while preserving raw captures", async () => {
    const store = new KnowledgeStore(storeRoot);
    const savedItem = fixture("12121212-1212-4212-8212-121212121212", "12121212-aaaa-4aaa-8aaa-121212121212", "Parsed Clear Title");
    const paths = await store.save(savedItem);

    const scan = await store.scanMaintenance();
    expect(scan.parsedResults).toMatchObject({
      parsedWebItems: 1,
      documentRows: 1,
      derivedFiles: 3
    });
    expect(scan.parsedResults.chunkRows).toBeGreaterThan(0);

    const cleared = await store.clearParsedResults();

    expect(cleared).toMatchObject({
      cleared: true,
      mode: "parsed",
      before: {
        parsedResults: {
          parsedWebItems: 1,
          documentRows: 1
        }
      },
      after: {
        tables: {
          webItems: 1,
          rawdocs: 1,
          documents: 0,
          chunks: 0
        },
        files: {
          rawdocs: 2,
          documents: 0,
          markdown: 0,
          assets: 0,
          totalContentFiles: 2
        },
        parsedResults: {
          parsedWebItems: 0,
          documentRows: 0,
          chunkRows: 0,
          derivedFiles: 0
        }
      }
    });
    expect(tableCount(storeRoot, "items")).toBe(1);
    expect(tableCount(storeRoot, "rawdocs")).toBe(1);
    expect(tableCount(storeRoot, "documents")).toBe(0);
    expect(tableCount(storeRoot, "chunks")).toBe(0);
    await expect(access(join(storeRoot, paths.rawHtmlPath))).resolves.toBeUndefined();
    await expect(access(join(storeRoot, paths.rawdocPath))).resolves.toBeUndefined();
    await expect(access(join(storeRoot, paths.documentPath))).rejects.toThrow();
    await expect(access(join(storeRoot, paths.markdownPath))).rejects.toThrow();
    await expect(store.status(savedItem.normalizedUrl)).resolves.toMatchObject({
      state: "captured",
      activeRawdocId: savedItem.rawdoc.rawdoc_id
    });

    store.close();
  });

  it("creates all database tables with the v3 capture and derived columns", async () => {
    const store = new KnowledgeStore(storeRoot);
    await store.ensure();

    expectStoreSchema(storeRoot);

    store.close();
  });

  it("builds searchable chunks and returns section-level search results", async () => {
    const store = new KnowledgeStore(storeRoot);
    const savedItem = fixture("55555555-5555-4555-8555-555555555555", "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", "Retrieval Title");

    await store.save(savedItem);

    const results = await store.search("retrieval systems", { limit: 5, trace: true });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      docId: savedItem.document.doc_id,
      rawdocId: savedItem.rawdoc.rawdoc_id,
      title: "Retrieval Title",
      sourceUrl: "https://example.com/article",
      normalizedUrl: "https://example.com/article",
      parserMethod: "defuddle"
    });
    expect(results[0].sectionIds.length).toBeGreaterThan(0);
    expect(results[0].snippet.toLowerCase()).toContain("retrieval");
    expect(results[0].trace).toMatchObject({
      queryTerms: ["retrieval", "systems"],
      matchedTerms: ["retrieval", "systems"],
      termCoverage: 1
    });

    store.close();
  });

  it("reranks broad FTS matches by query term coverage", async () => {
    const store = new KnowledgeStore(storeRoot);
    const target = fixture(
      "88888888-8888-4888-8888-888888888888",
      "88888888-aaaa-4aaa-8aaa-888888888888",
      "Grounded Retrieval",
      "Grounded Retrieval",
      "https://example.com/grounded"
    );
    const noisy = fixture(
      "99999999-9999-4999-8999-999999999999",
      "99999999-aaaa-4aaa-8aaa-999999999999",
      "Noisy Retrieval",
      "Noisy Retrieval",
      "https://example.com/noisy"
    );
    noisy.document.sections = [
      { section_id: "heading-1", type: "heading", level: 1, content: "Retrieval" },
      {
        section_id: "para-1",
        type: "paragraph",
        content: "Retrieval retrieval retrieval retrieval retrieval only repeats one broad term."
      }
    ];

    await store.save(noisy);
    await store.save(target);

    const results = await store.search("retrieval citations", { limit: 5, trace: true });
    expect(results.length).toBeGreaterThanOrEqual(2);
    expect(results[0]).toMatchObject({
      normalizedUrl: "https://example.com/grounded",
      trace: {
        matchedTerms: ["retrieval", "citations"],
        termCoverage: 1
      }
    });
    expect(results.find((result) => result.normalizedUrl === "https://example.com/noisy")?.trace?.termCoverage).toBe(0.5);

    store.close();
  });

  it("packs ranked chunks into citation-ready context", async () => {
    const store = new KnowledgeStore(storeRoot);
    const savedItem = fixture("12121212-1212-4121-8121-121212121212", "abababab-abab-4bab-8bab-abababababab", "Context Title");

    await store.save(savedItem);

    const pack = await store.retrieveContext("retrieval systems", { limit: 3, maxChars: 2000, trace: true });
    expect(pack).toMatchObject({
      query: "retrieval systems",
      retriever: "sqlite_fts",
      packer: "section_chunk_v1",
      budget: {
        maxChars: 2000
      }
    });
    expect(pack.budget.usedChars).toBe(pack.contextText.length);
    expect(pack.budget.usedChars).toBeLessThanOrEqual(2000);
    expect(pack.contextText).toContain("[1] Context Title");
    expect(pack.contextText).toContain("Source: https://example.com/article");
    expect(pack.contextText).toContain("retrieval systems use chunking and citations");
    expect(pack.citations).toHaveLength(1);
    expect(pack.citations[0]).toMatchObject({
      citationId: expect.any(String),
      marker: "[1]",
      rank: 1,
      docId: savedItem.document.doc_id,
      rawdocId: savedItem.rawdoc.rawdoc_id,
      sourceUrl: "https://example.com/article",
      normalizedUrl: "https://example.com/article",
      truncated: false,
      trace: {
        termCoverage: 1
      }
    });
    expect(pack.citations[0].sectionIds.length).toBeGreaterThan(0);
    expect(pack.citations[0].content).toContain("Title: Context Title");

    store.close();
  });

  it("applies context character budget with truncation", async () => {
    const store = new KnowledgeStore(storeRoot);
    const savedItem = fixture(
      "34343434-3434-4434-8434-343434343434",
      "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd",
      "Long Context",
      "Long Context",
      "https://example.com/long-context"
    );
    savedItem.document.sections = [
      { section_id: "heading-1", type: "heading", level: 1, content: "Long Retrieval" },
      {
        section_id: "para-1",
        type: "paragraph",
        content: `retrieval citations ${"context packer ".repeat(120)}`
      }
    ];

    await store.save(savedItem);

    const pack = await store.retrieveContext("retrieval citations", { limit: 1, maxChars: 500 });
    expect(pack.budget.maxChars).toBe(500);
    expect(pack.budget.usedChars).toBeLessThanOrEqual(500);
    expect(pack.contextText.length).toBeLessThanOrEqual(500);
    expect(pack.citations).toHaveLength(1);
    expect(pack.citations[0]).toMatchObject({
      citationId: expect.any(String),
      truncated: true
    });
    expect(pack.citations[0].content).toContain("[truncated]");

    store.close();
  });

  it("tracks item category and filters by category and tag", async () => {
    const store = new KnowledgeStore(storeRoot);
    const defaultItem = fixture("40000000-0000-4000-8000-000000000001", "40000000-0000-4000-8000-00000000000a", "Default", "Default", "https://example.com/default", {
      tags: ["shared", "default-only"]
    });
    const botItem = fixture("40000000-0000-4000-8000-000000000002", "40000000-0000-4000-8000-00000000000b", "Bot", "Bot", "https://example.com/bot", {
      tags: ["shared", "agent-only"]
    });

    await store.save(defaultItem);
    await store.save({ ...botItem, category: "bot" });

    const all = await store.listItems();
    expect(all.items.map((item) => item.category)).toEqual(expect.arrayContaining(["default", "bot"]));

    expect((await store.listItems(undefined, 50, { category: "default" })).items.map((item) => item.title)).toEqual(["Default"]);
    expect((await store.listItems(undefined, 50, { category: "bot" })).items.map((item) => item.title)).toEqual(["Bot"]);
    expect((await store.listItems(undefined, 50, { tag: "shared" })).items).toHaveLength(2);
    expect((await store.listItems(undefined, 50, { category: "bot", tag: "shared" })).items).toHaveLength(1);

    expect(await store.listTags("bot")).toEqual([
      { tag: "agent-only", count: 1 },
      { tag: "shared", count: 1 }
    ]);

    // Omitting the category targets default.
    await store.save(botItem);
    expect((await store.listItems(undefined, 50, { category: "bot" })).items).toHaveLength(0);
    expect((await store.listItems(undefined, 50, { category: "default" })).items).toHaveLength(2);
    store.close();
  });

  it("falls back to LIKE for short terms and uses trigram FTS for longer terms", async () => {
    const store = new KnowledgeStore(storeRoot);
    const saved = fixture("41000000-0000-4000-8000-000000000001", "41000000-0000-4000-8000-00000000000a", "Chinese", "Chinese", "https://example.com/chinese", {
      sections: [
        { section_id: "heading-1", type: "heading", level: 1, content: "影之刃零" },
        { section_id: "para-1", type: "paragraph", content: "影之刃零是一款动作游戏，支持中文检索。" }
      ]
    });
    await store.save(saved);

    expect(await store.search("影之", { limit: 5 })).toHaveLength(1);
    expect(await store.search("影之刃", { limit: 5 })).toHaveLength(1);
    expect(await store.search("不存在", { limit: 5 })).toHaveLength(0);
    store.close();
  });

  it("skips indexing when search is off but still stores items", async () => {
    const store = new KnowledgeStore(storeRoot, { search: "off" });
    const saved = fixture("42000000-0000-4000-8000-000000000001", "42000000-0000-4000-8000-00000000000a", "Offline");
    await store.save(saved);

    expect(tableCount(storeRoot, "items")).toBe(1);
    expect(tableCount(storeRoot, "chunks")).toBe(0);
    expect(await store.search("retrieval")).toEqual([]);
    expect(await store.retrieveContext("retrieval")).toMatchObject({
      retriever: "disabled",
      contextText: "",
      citations: []
    });
    store.close();
  });

  it("reindexes chunks that were written while search was disabled", async () => {
    const saved = fixture("43000000-0000-4000-8000-000000000001", "43000000-0000-4000-8000-00000000000a", "Reindex");
    const offline = new KnowledgeStore(storeRoot, { search: "off" });
    await offline.save(saved);
    offline.close();
    expect(tableCount(storeRoot, "chunks")).toBe(0);

    const online = new KnowledgeStore(storeRoot, { search: "fts" });
    const report = await online.reindexSearch();
    expect(report.documents).toBe(1);
    expect(report.chunks).toBeGreaterThan(0);
    expect(await online.search("retrieval systems", { limit: 5 })).toHaveLength(1);
    online.close();
  });

  it("runs hybrid retrieval with RRF and vector-only recall", async () => {
    const store = new KnowledgeStore(storeRoot, { search: "hybrid", embedder: new FakeEmbedder() });
    const game = fixture("50000000-0000-4000-8000-000000000001", "50000000-0000-4000-8000-00000000000a", "Game", "Game", "https://example.com/game", {
      sections: [
        { section_id: "para-1", type: "paragraph", content: "影之刃零是一款动作游戏，支持中文检索。" }
      ]
    });
    const concept = fixture("50000000-0000-4000-8000-000000000002", "50000000-0000-4000-8000-00000000000b", "Concept", "Concept", "https://example.com/concept", {
      sections: [
        { section_id: "para-1", type: "paragraph", content: "这是概念说明。" }
      ]
    });
    await store.save(game);
    await store.save(concept);

    expect(store.retriever).toBe("hybrid");
    expect(tableCount(storeRoot, "chunk_embeddings")).toBeGreaterThan(0);

    // "game" is absent from the Chinese text, so only the vector side can recall it.
    const vectorOnly = await store.search("game", { limit: 5 });
    expect(vectorOnly).toHaveLength(1);
    expect(vectorOnly[0].normalizedUrl).toBe("https://example.com/game");

    const both = await store.search("概念", { limit: 5 });
    expect(both[0].normalizedUrl).toBe("https://example.com/concept");

    const pack = await store.retrieveContext("game", { limit: 2, maxChars: 1000 });
    expect(pack.retriever).toBe("hybrid");
    expect(pack.citations.length).toBeGreaterThan(0);
    store.close();
  });

  it("backfills embeddings when switching from fts to hybrid", async () => {
    const saved = fixture("51000000-0000-4000-8000-000000000001", "51000000-0000-4000-8000-00000000000a", "Game", "Game", "https://example.com/game", {
      sections: [
        { section_id: "para-1", type: "paragraph", content: "影之刃零是一款动作游戏。" }
      ]
    });
    const plain = new KnowledgeStore(storeRoot, { search: "fts" });
    await plain.save(saved);
    plain.close();
    expect(tableCount(storeRoot, "chunk_embeddings")).toBe(0);

    const hybrid = new KnowledgeStore(storeRoot, { search: "hybrid", embedder: new FakeEmbedder() });
    const report = await hybrid.reindexSearch();
    expect(report.embeddings).toBeGreaterThan(0);
    expect(tableCount(storeRoot, "chunk_embeddings")).toBeGreaterThan(0);
    expect(await hybrid.search("game", { limit: 5 })).toHaveLength(1);
    hybrid.close();
  });

  it("deletes embedding rows when documents are replaced, removed, or cleared", async () => {
    const store = new KnowledgeStore(storeRoot, { search: "hybrid", embedder: new FakeEmbedder() });
    const first = fixture(
      "52000000-0000-4000-8000-000000000001",
      "52000000-0000-4000-8000-00000000000a",
      "Game"
    );
    await store.save(first);
    expect(tableCount(storeRoot, "chunk_embeddings")).toBeGreaterThan(0);
    expect(orphanEmbeddingCount(storeRoot)).toBe(0);

    const replacement = fixture(
      "52000000-0000-4000-8000-000000000002",
      "52000000-0000-4000-8000-00000000000b",
      "Game updated"
    );
    await store.save(replacement);
    expect(tableCount(storeRoot, "documents")).toBe(1);
    expect(orphanEmbeddingCount(storeRoot)).toBe(0);

    await store.deleteByUrl(first.normalizedUrl, "remove");
    expect(tableCount(storeRoot, "chunks")).toBe(0);
    expect(tableCount(storeRoot, "chunk_embeddings")).toBe(0);

    const reparsed = fixture(
      "52000000-0000-4000-8000-000000000003",
      "52000000-0000-4000-8000-00000000000c",
      "Game reparsed"
    );
    await store.save(reparsed);
    expect(tableCount(storeRoot, "chunk_embeddings")).toBeGreaterThan(0);

    await store.clearParsedResults();
    expect(tableCount(storeRoot, "chunks")).toBe(0);
    expect(tableCount(storeRoot, "chunk_embeddings")).toBe(0);

    const final = fixture(
      "52000000-0000-4000-8000-000000000004",
      "52000000-0000-4000-8000-00000000000d",
      "Game final"
    );
    await store.save(final);
    expect(tableCount(storeRoot, "chunk_embeddings")).toBeGreaterThan(0);

    await store.clearAll();
    expect(tableCount(storeRoot, "chunks")).toBe(0);
    expect(tableCount(storeRoot, "chunk_embeddings")).toBe(0);
    store.close();
  });

});

function expectStoreSchema(root: string): void {
  const database = new DatabaseSync(join(root, "index.sqlite3"));
  try {
    const tables = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => (row as { name: string }).name);

    const publicTables = tables.filter((table) => !table.startsWith("chunks_fts_"));
    expect(publicTables).toEqual([
      "annotations",
      "batch_items",
      "batch_jobs",
      "collection_memberships",
      "documents",
      "epub_metadata",
      "item_aliases",
      "items",
      "rawdocs",
      "translation_parts",
      "translations"
    ]);

    const columnsByTable = Object.fromEntries(
      tables.map((table) => [
        table,
        database
          .prepare(`PRAGMA table_info(${table})`)
          .all()
          .map((column) => (column as { name: string }).name)
      ])
    );

    expect(columnsByTable.items).toEqual(expect.arrayContaining([
      "item_id",
      "item_type",
      "source_type",
      "identity_key",
      "title",
      "subtitle",
      "creators_json",
      "language",
      "tags_json",
      "category",
      "state",
      "member_visibility_mode",
      "active_capture_id",
      "active_doc_id",
      "created_at",
      "updated_at",
      "parsed_at",
      "reading_progress_json",
      "content_hash",
      "content_bytes",
      "section_count",
      "asset_count"
    ]));
    expect(columnsByTable.items).not.toContain("owner");
    expect(columnsByTable.item_aliases).toEqual(expect.arrayContaining([
      "alias_id",
      "item_id",
      "alias_type",
      "alias_value",
      "is_primary",
      "created_at"
    ]));
    expect(columnsByTable.documents).toEqual(expect.arrayContaining([
      "doc_id",
      "item_id",
      "capture_id",
      "title",
      "page_title",
      "source_url",
      "language",
      "authors_json",
      "published_at",
      "parser_version",
      "parser_method",
      "parser_profile",
      "content_hash",
      "outline_path",
      "created_at",
      "updated_at"
    ]));
    expect(columnsByTable.rawdocs).toEqual(expect.arrayContaining([
      "capture_id",
      "item_id",
      "source_uri",
      "source_type",
      "input_mode",
      "content_type",
      "content_length",
      "content_hash",
      "content_ext",
      "page_title",
      "captured_at",
      "fetched_at",
      "created_at"
    ]));
    expect(columnsByTable.collection_memberships).toEqual(expect.arrayContaining([
      "membership_id",
      "collection_item_id",
      "member_item_id",
      "order_index",
      "depth",
      "parent_membership_id",
      "inclusion_mode",
      "inclusion_reason",
      "source_rule_id",
      "created_at",
      "updated_at"
    ]));
    expect(columnsByTable.batch_jobs).toEqual([
      "job_id",
      "collection_id",
      "source_page_url",
      "mode",
      "state",
      "total_count",
      "saved_count",
      "skipped_count",
      "failed_count",
      "cancelled_count",
      "options_json",
      "created_at",
      "started_at",
      "finished_at"
    ]);
    expect(columnsByTable.batch_items).toEqual([
      "item_id",
      "job_id",
      "collection_id",
      "url",
      "normalized_url",
      "source",
      "title_hint",
      "state",
      "rawdoc_id",
      "doc_id",
      "error_code",
      "error_message",
      "attempt_count",
      "created_at",
      "updated_at"
    ]);
    expect(columnsByTable.epub_metadata).toEqual([
      "item_id",
      "isbn",
      "publisher",
      "published_at",
      "identifiers_json",
      "cover_asset_id",
      "chapter_count",
      "metadata_json"
    ]);
    expect(columnsByTable.annotations).toEqual(expect.arrayContaining([
      "annotation_id",
      "doc_id",
      "section_id",
      "type",
      "text_ref",
      "note",
      "color",
      "label",
      "ai_model",
      "summary_level",
      "status",
      "orphaned",
      "created_at",
      "updated_at"
    ]));

    const userVersion = database.prepare("PRAGMA user_version").get() as { user_version: number };
    expect(userVersion.user_version).toBe(22);

    for (const [table, columns] of Object.entries(columnsByTable)) {
      expect(columns.filter((column) => column.endsWith("_path") && column !== "heading_path"))
        .toEqual(table === "documents" ? ["outline_path"] : []);
    }
  } finally {
    database.close();
  }

  const shardPath = searchShardPaths(root)[0];
  expect(shardPath).toBeDefined();
  const shard = new DatabaseSync(shardPath);
  try {
    const tables = shard.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
      .map((row) => (row as { name: string }).name);
    expect(tables).toEqual(expect.arrayContaining(["chunks", "chunks_fts", "chunk_embeddings"]));
    const columns = shard.prepare("PRAGMA table_info(chunks)").all()
      .map((column) => (column as { name: string }).name);
    expect(columns).toEqual(expect.arrayContaining([
      "chunk_id", "doc_id", "item_id", "capture_id", "chunk_index", "title", "page_title",
      "source_url", "normalized_url", "source_type", "category", "heading_path", "section_ids_json",
      "text", "token_estimate", "char_count", "parser_version", "parser_method", "parser_profile",
      "content_hash", "created_at", "updated_at"
    ]));
  } finally {
    shard.close();
  }
}

function tableCount(root: string, table: string): number {
  if (table === "chunks" || table === "chunk_embeddings") {
    return searchShardPaths(root).reduce((sum, path) => {
      const shard = new DatabaseSync(path);
      try {
        return sum + (shard.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;
      } finally {
        shard.close();
      }
    }, 0);
  }
  const database = new DatabaseSync(join(root, "index.sqlite3"));
  try {
    return (database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;
  } finally {
    database.close();
  }
}

function orphanEmbeddingCount(root: string): number {
  return searchShardPaths(root).reduce((sum, path) => {
    const database = new DatabaseSync(path);
    try {
      const row = database.prepare(`
        SELECT COUNT(*) AS count
        FROM chunk_embeddings e
        WHERE NOT EXISTS (SELECT 1 FROM chunks c WHERE c.chunk_id = e.chunk_id)
      `).get() as { count: number };
      return sum + row.count;
    } finally {
      database.close();
    }
  }, 0);
}

function searchShardPaths(root: string): string[] {
  return readdirSync(root)
    .filter((name) => /^[a-z][a-z0-9_-]*\.search\.\d{6}\.sqlite3$/.test(name))
    .map((name) => join(root, name));
}

function fixture(
  docId: string,
  rawdocId: string,
  title: string,
  pageTitle = title,
  normalizedUrl = "https://example.com/article",
  options: { tags?: string[]; sections?: KnowledgeDocument["sections"] } = {}
): {
  normalizedUrl: string;
  html: string;
  rawdoc: RawDoc;
  document: KnowledgeDocument;
  markdown: string;
} {
  const html = `<!doctype html><title>${pageTitle}</title><article>${title}</article>`;
  const originalUrl = `${normalizedUrl}?utm_source=x`;

  return {
    normalizedUrl: originalUrl,
    html,
    rawdoc: {
      rawdoc_id: rawdocId,
      source_type: "url",
      source_uri: normalizedUrl,
      fetch_time: "2026-05-12T00:00:00.000Z",
      content_type: "text/html",
      content_length: Buffer.byteLength(html),
      metadata: {
        inputMode: "browser_html",
        parserMethod: "defuddle",
        pageTitle,
        contentTitle: title,
        displayTitle: pageTitle,
        originalUrl,
        canonicalUrl: normalizedUrl,
        normalizedUrl
      }
    },
    document: {
      doc_id: docId,
      meta: {
        title,
        page_title: pageTitle,
        tags: options.tags ?? [],
        source: {
          type: "html",
          url: normalizedUrl,
          rawdoc_id: rawdocId
        },
        authors: ["Ada"],
        ingested_at: "2026-05-12T00:00:00.000Z",
        parser_version: "knowledge-ingest-server/0.1:defuddle"
      },
      sections: options.sections ?? [
        { section_id: "heading-1", type: "heading", level: 1, content: "Intro" },
        {
          section_id: "para-1",
          type: "paragraph",
          content: `${title} explains how retrieval systems use chunking and citations to return grounded answers.`
        },
        {
          section_id: "para-2",
          type: "paragraph",
          content: "A second section mentions SQLite FTS search, parser diagnostics, and evaluation loops."
        }
      ]
    },
    markdown: `# ${title}\n\n${title} explains how retrieval systems use chunking and citations to return grounded answers.\n`
  };
}

class FakeEmbedder implements KnowledgeEmbedder {
  readonly provider = "fake";
  readonly model = "fake-embed-v1";
  readonly dim = 4;

  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => {
      const values = [0, 0, 0, 0.01];
      if (/retrieval|检索/i.test(text)) values[0] = 1;
      if (/concept|概念/i.test(text)) values[1] = 1;
      if (/game|游戏/i.test(text)) values[2] = 1;
      return normalizeVector(values);
    });
  }
}
