import type { AnnotationContext, ExtensionSettings, ReaderBootstrapResult, ReadingProgressSnapshot, TranslationBundleResponse } from "./types.js";
import type { ReadingActivityEvent } from "@uknowledge/knowledge-schema";

const DATABASE_NAME = "knowledge-suite-reader-cache";
const DATABASE_VERSION = 4;
const LIST_STORE = "lists";
const ITEM_STORE = "items";
const PROGRESS_STORE = "progress";
const ASSET_STORE = "assets";
const TRANSLATION_STORE = "translations";
const ANNOTATION_CONTEXT_STORE = "annotation-contexts";
const ACTIVITY_QUEUE_STORE = "reading-activity-queue";
const ACTIVITY_FAILED_STORE = "reading-activity-failed";
const MAX_ANNOTATION_CONTEXTS = 100;
const MAX_LIST_SNAPSHOTS = 20;
export const MAX_CACHED_READER_ITEMS = 10;
const MAX_PROGRESS_SNAPSHOTS = 1000;
const MAX_CACHED_ASSET_BYTES = 100 * 1024 * 1024;
export const MAX_CACHED_TRANSLATIONS = 10;
const MAX_CACHED_TRANSLATION_BYTES = 4 * 1024 * 1024;

export interface CacheRecord<T> {
  key: string;
  value: T;
  cachedAt: number;
  lastAccessedAt: number;
}

export interface CachedReaderItem {
  key: string;
  bootstrap: ReaderBootstrapResult;
  etag?: string;
  markdown?: string;
  cachedAt: number;
  lastAccessedAt: number;
}

export interface CachedTranslation {
  key: string;
  docId: string;
  targetLang: string;
  etag?: string;
  bundle: TranslationBundleResponse;
  cachedAt: number;
  lastAccessedAt: number;
}

export interface CachedReadingProgress {
  key: string;
  progress: ReadingProgressSnapshot | null;
  dirty: boolean;
  savedAt: number;
  lastAccessedAt: number;
}

interface CachedAsset {
  key: string;
  blob: Blob;
  size: number;
  lastAccessedAt: number;
}

let databasePromise: Promise<IDBDatabase> | undefined;

export function getReaderCacheScope(settings: ExtensionSettings, category: string): string {
  return `${getReaderServerScope(settings)}|${category}`;
}

export function getReaderServerScope(settings: ExtensionSettings): string {
  const profile = settings.profiles.find((candidate) => candidate.id === settings.activeProfileId);
  const serverUrl = (profile?.serverUrl ?? settings.serverUrl).trim().replace(/\/+$/u, "");
  return `${settings.activeProfileId}|${serverUrl}`;
}

export async function enqueueReadingActivity(scope: string, event: ReadingActivityEvent): Promise<void> {
  const db = await openDatabase();
  const transaction = db.transaction(ACTIVITY_QUEUE_STORE, "readwrite");
  transaction.objectStore(ACTIVITY_QUEUE_STORE).put({ key: event.eventId, scope, queuedAt: Date.now(), event });
  await activityTransactionDone(transaction);
}

export async function readPendingActivity(scope: string): Promise<ReadingActivityEvent[]> {
  const db = await openDatabase();
  const transaction = db.transaction(ACTIVITY_QUEUE_STORE, "readonly");
  const range = IDBKeyRange.bound([scope, 0], [scope, Number.MAX_SAFE_INTEGER]);
  const request = transaction.objectStore(ACTIVITY_QUEUE_STORE).index("by-scope-time").getAll(range, 100);
  await activityTransactionDone(transaction);
  return (request.result as Array<{ event: ReadingActivityEvent }>).map(({ event }) => event);
}

export async function settleReadingActivity(
  scope: string, events: Array<{ event: ReadingActivityEvent; reason?: string }>
): Promise<void> {
  const db = await openDatabase();
  const transaction = db.transaction([ACTIVITY_QUEUE_STORE, ACTIVITY_FAILED_STORE], "readwrite");
  const pending = transaction.objectStore(ACTIVITY_QUEUE_STORE);
  const failed = transaction.objectStore(ACTIVITY_FAILED_STORE);
  for (const { event, reason } of events) {
    if (reason) failed.put({ key: event.eventId, scope, event, reason, rejectedAt: Date.now() });
    pending.delete(event.eventId);
  }
  await activityTransactionDone(transaction);
}

function activityTransactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error("Reading activity transaction aborted."));
  });
}

export function getReaderItemCacheKey(scope: string, itemId: string): string {
  return `${scope}|item|${itemId}`;
}

export function getReaderProgressCacheKey(scope: string, itemId: string): string {
  return `${scope}|progress|${itemId}`;
}

export function getReaderTranslationCacheKey(scope: string, itemId: string, targetLang: string): string {
  return `${scope}|translation|${itemId}|${targetLang.toLowerCase()}`;
}

export async function getCachedList<T>(key: string): Promise<CacheRecord<T> | undefined> {
  return getAndTouch<CacheRecord<T>>(LIST_STORE, key);
}

export async function putCachedList<T>(key: string, value: T): Promise<void> {
  await putLruRecord(LIST_STORE, {
    key,
    value,
    cachedAt: Date.now(),
    lastAccessedAt: Date.now()
  }, MAX_LIST_SNAPSHOTS);
}

export async function getCachedReaderItem(key: string): Promise<CachedReaderItem | undefined> {
  return getAndTouch<CachedReaderItem>(ITEM_STORE, key);
}

export async function peekCachedReaderItem(key: string): Promise<CachedReaderItem | undefined> {
  return getAndTouch<CachedReaderItem>(ITEM_STORE, key, false);
}

export async function getCachedAnnotationContext(key: string): Promise<AnnotationContext | undefined> {
  return (await getAndTouch<CacheRecord<AnnotationContext>>(ANNOTATION_CONTEXT_STORE, key))?.value;
}

export async function putCachedAnnotationContext(key: string, value: AnnotationContext): Promise<void> {
  const now = Date.now();
  await putLruRecord(ANNOTATION_CONTEXT_STORE, { key, value, cachedAt: now, lastAccessedAt: now }, MAX_ANNOTATION_CONTEXTS);
}

export async function putCachedReaderItem(entry: CachedReaderItem): Promise<void> {
  await putLruRecord(ITEM_STORE, entry, MAX_CACHED_READER_ITEMS);
}

export async function deleteCachedReaderItem(key: string): Promise<void> {
  try {
    const db = await openDatabase();
    const transaction = db.transaction(ITEM_STORE, "readwrite");
    transaction.objectStore(ITEM_STORE).delete(key);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onabort = transaction.onerror = () => reject(transaction.error);
    });
  } catch {
    // The Reader can still discard the in-memory copy when storage is unavailable.
  }
}

export async function getCachedTranslation(key: string): Promise<CachedTranslation | undefined> {
  return getAndTouch<CachedTranslation>(TRANSLATION_STORE, key);
}

export async function putCachedTranslation(entry: CachedTranslation): Promise<void> {
  try {
    if (new Blob([JSON.stringify(entry.bundle)]).size > MAX_CACHED_TRANSLATION_BYTES) return;
    await putLruRecord(TRANSLATION_STORE, entry, MAX_CACHED_TRANSLATIONS);
  } catch {
    // Translation caching is optional; the server stays the source of truth.
  }
}

export async function getCachedProgress(key: string): Promise<CachedReadingProgress | undefined> {
  return getAndTouch<CachedReadingProgress>(PROGRESS_STORE, key);
}

export async function putCachedProgress(entry: CachedReadingProgress): Promise<void> {
  try {
    const database = await openDatabase();
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(PROGRESS_STORE, "readwrite");
      const store = transaction.objectStore(PROGRESS_STORE);
      const request = store.getAll() as IDBRequest<CachedReadingProgress[]>;
      request.onsuccess = () => {
        const records = new Map(request.result.map((record) => [record.key, record]));
        records.set(entry.key, entry);
        store.put(entry);
        const clean = [...records.values()]
          .filter((record) => !record.dirty)
          .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);
        while (records.size > MAX_PROGRESS_SNAPSHOTS && clean.length > 0) {
          const oldest = clean.shift();
          if (!oldest) break;
          records.delete(oldest.key);
          store.delete(oldest.key);
        }
      };
      request.onerror = () => reject(request.error ?? new Error("Could not read cached progress."));
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error("Could not store cached progress."));
      transaction.onabort = () => reject(transaction.error ?? new Error("Cached progress transaction aborted."));
    });
  } catch {
    // The server remains the durable source of truth when local storage is unavailable.
  }
}

export async function getCachedAsset(key: string): Promise<Blob | undefined> {
  try {
    const record = await getAndTouch<CachedAsset>(ASSET_STORE, key);
    return record?.blob;
  } catch {
    return undefined;
  }
}

export async function putCachedAsset(key: string, blob: Blob): Promise<void> {
  if (blob.size <= 0 || blob.size > MAX_CACHED_ASSET_BYTES) return;
  try {
    const database = await openDatabase();
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(ASSET_STORE, "readwrite");
      const store = transaction.objectStore(ASSET_STORE);
      const request = store.getAll() as IDBRequest<CachedAsset[]>;
      request.onsuccess = () => {
        const records = new Map(request.result.map((record) => [record.key, record]));
        const next: CachedAsset = { key, blob, size: blob.size, lastAccessedAt: Date.now() };
        records.set(key, next);
        store.put(next);
        let total = [...records.values()].reduce((sum, record) => sum + record.size, 0);
        const oldestFirst = [...records.values()].sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);
        for (const record of oldestFirst) {
          if (total <= MAX_CACHED_ASSET_BYTES) break;
          records.delete(record.key);
          store.delete(record.key);
          total -= record.size;
        }
      };
      request.onerror = () => reject(request.error ?? new Error("Could not read cached assets."));
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error("Could not store cached asset."));
      transaction.onabort = () => reject(transaction.error ?? new Error("Cached asset transaction aborted."));
    });
  } catch {
    // Asset caching is optional; render the fetched Blob even when IndexedDB is full.
  }
}

async function getAndTouch<T extends { key: string; lastAccessedAt: number }>(
  storeName: string,
  key: string,
  touch = true
): Promise<T | undefined> {
  try {
    const database = await openDatabase();
    return await new Promise<T | undefined>((resolve, reject) => {
      const transaction = database.transaction(storeName, touch ? "readwrite" : "readonly");
      const store = transaction.objectStore(storeName);
      const request = store.get(key) as IDBRequest<T | undefined>;
      let result: T | undefined;
      request.onsuccess = () => {
        result = request.result;
        if (result && touch) {
          result.lastAccessedAt = Date.now();
          store.put(result);
        }
      };
      request.onerror = () => reject(request.error ?? new Error("Could not read cache entry."));
      transaction.oncomplete = () => resolve(result);
      transaction.onerror = () => reject(transaction.error ?? new Error("Cache read transaction failed."));
      transaction.onabort = () => reject(transaction.error ?? new Error("Cache read transaction aborted."));
    });
  } catch {
    return undefined;
  }
}

async function putLruRecord<T extends { key: string; lastAccessedAt: number }>(
  storeName: string,
  entry: T,
  limit: number
): Promise<void> {
  try {
    const database = await openDatabase();
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(storeName, "readwrite");
      const store = transaction.objectStore(storeName);
      const request = store.getAll() as IDBRequest<T[]>;
      request.onsuccess = () => {
        const entries = new Map(request.result.map((record) => [record.key, record]));
        entries.set(entry.key, entry);
        store.put(entry);
        const oldestFirst = [...entries.values()].sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);
        while (oldestFirst.length > limit) {
          const oldest = oldestFirst.shift();
          if (oldest) store.delete(oldest.key);
        }
      };
      request.onerror = () => reject(request.error ?? new Error("Could not read cache entries."));
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error("Could not store cache entry."));
      transaction.onabort = () => reject(transaction.error ?? new Error("Cache write transaction aborted."));
    });
  } catch {
    // Cache writes must never block normal List or Reader use.
  }
}

function openDatabase(): Promise<IDBDatabase> {
  if (databasePromise) return databasePromise;
  databasePromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is unavailable."));
      return;
    }
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    let blocked = false;
    request.onupgradeneeded = () => {
      const database = request.result;
      for (const storeName of [LIST_STORE, ITEM_STORE, PROGRESS_STORE, ASSET_STORE, TRANSLATION_STORE, ANNOTATION_CONTEXT_STORE]) {
        if (!database.objectStoreNames.contains(storeName)) {
          database.createObjectStore(storeName, { keyPath: "key" });
        }
      }
      if (!database.objectStoreNames.contains(ACTIVITY_QUEUE_STORE)) {
        database.createObjectStore(ACTIVITY_QUEUE_STORE, { keyPath: "key" })
          .createIndex("by-scope-time", ["scope", "queuedAt"]);
        database.createObjectStore(ACTIVITY_FAILED_STORE, { keyPath: "key" });
      }
    };
    request.onsuccess = () => {
      const database = request.result;
      if (blocked) {
        database.close();
        return;
      }
      database.onversionchange = () => {
        database.close();
        databasePromise = undefined;
      };
      resolve(database);
    };
    request.onerror = () => reject(request.error ?? new Error("Could not open Reader cache."));
    request.onblocked = () => {
      blocked = true;
      reject(new Error("Reader cache upgrade was blocked."));
    };
  }).catch((error: unknown) => {
    databasePromise = undefined;
    throw error;
  });
  return databasePromise;
}
