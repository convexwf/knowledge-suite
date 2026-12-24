import {
  ReadingActivityBatchSchema,
  ReadingActivityEventSchema,
  ReadingActivityQuerySchema,
  readingCharCount,
  type KnowledgeDocument,
  type ReadingActivityEvent,
  type ReadingActivityResult,
  type ReadingActivityStats
} from "@uknowledge/knowledge-schema";
import type { FastifyInstance } from "fastify";
import type { CategoryStoreRegistry } from "./category-store.js";
import { ReadingActivityStore } from "./reading-activity-store.js";
import { readingActivityBuckets } from "./reading-activity-time.js";

export function registerReadingActivity(app: FastifyInstance, root: string, stores: CategoryStoreRegistry): void {
  const activity = new ReadingActivityStore(root);
  app.addHook("onClose", () => activity.close());

  app.post("/api/reading-activity/events", { bodyLimit: 256 * 1024 }, async (request, reply) => {
    const batch = ReadingActivityBatchSchema.safeParse(request.body);
    if (!batch.success) return reply.code(400).send({ error: "invalid_reading_activity_batch" });
    const receivedAt = Date.now();
    const documents = new Map<string, Promise<ActivityDocument | undefined>>();
    const valid: ReadingActivityEvent[] = [];
    const validIndices: number[] = [];
    const results: ReadingActivityResult[] = [];
    for (const [index, value] of batch.data.events.entries()) {
      const parsed = ReadingActivityEventSchema.safeParse(value);
      if (!parsed.success) {
        const id = (value as { eventId?: unknown } | null)?.eventId;
        results[index] = { eventId: typeof id === "string" ? id : null, status: "rejected", reason: "invalid_event" };
        continue;
      }
      const event = parsed.data;
      const reason = await validateEvent(event, receivedAt, documents, stores);
      if (reason) {
        results[index] = { eventId: event.eventId, status: "rejected", reason };
      } else {
        valid.push(event);
        validIndices.push(index);
      }
    }
    activity.append(valid, receivedAt).forEach((result, index) => {
      results[validIndices[index]] = result;
    });
    return { results };
  });

  app.get("/api/reading-activity/stats", async (request, reply): Promise<ReadingActivityStats | void> => {
    const parsed = ReadingActivityQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      await reply.code(400).send({ error: "invalid_reading_activity_query", issues: parsed.error.issues });
      return;
    }
    const query = parsed.data;
    let buckets;
    try {
      buckets = readingActivityBuckets(query);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      await reply.code(400).send({ error: "invalid_reading_activity_range", message: error.message });
      return;
    }
    const result = activity.stats(query, buckets);
    const categories = stores.registeredCategories;
    await Promise.all(result.items.map(async (item) => {
      if (categories.includes(item.category)) {
        const entry = await stores.getStore(item.category).loadItem(item.itemId);
        item.title = entry?.displayTitle ?? entry?.title;
      }
    }));
    return result;
  });
}

interface ActivityDocument {
  document: KnowledgeDocument;
  category?: string;
  itemId?: string;
  charCounts: Map<number, number>;
}

async function validateEvent(
  event: ReadingActivityEvent, receivedAt: number,
  documents: Map<string, Promise<ActivityDocument | undefined>>, stores: CategoryStoreRegistry
): Promise<string | undefined> {
  const eventTime = event.type === "active_span" ? event.endAt : event.occurredAt;
  if (eventTime > receivedAt + 5 * 60_000) return "future_timestamp";
  if (event.type === "active_span" && (event.endAt <= event.startAt || event.endAt - event.startAt > 15_000)) {
    return "invalid_active_span";
  }
  let lookup = documents.get(event.docId);
  if (!lookup) {
    lookup = loadActivityDocument(event.docId, event.category, stores);
    documents.set(event.docId, lookup);
  }
  const snapshot = await lookup;
  if (!snapshot) return undefined;
  if (snapshot.itemId && (snapshot.itemId !== event.itemId || snapshot.category !== event.category)) {
    return "document_subject_mismatch";
  }
  if (event.type === "active_span") return undefined;
  const section = snapshot.document.sections[event.sectionIndex];
  if (!section || section.type !== event.sectionType || (section.section_id ?? null) !== event.sectionId) {
    return "section_mismatch";
  }
  let count = snapshot.charCounts.get(event.sectionIndex);
  if (count === undefined) {
    count = readingCharCount(section);
    snapshot.charCounts.set(event.sectionIndex, count);
  }
  if (count !== event.charCount) return "char_count_mismatch";
  return undefined;
}

async function loadActivityDocument(
  docId: string, preferredCategory: string, stores: CategoryStoreRegistry
): Promise<ActivityDocument | undefined> {
  const document = await stores.getStore().loadDocument(docId);
  if (!document) return undefined;
  const registered = stores.registeredCategories;
  const categories = registered.includes(preferredCategory)
    ? [preferredCategory, ...registered.filter((category) => category !== preferredCategory)]
    : registered;
  for (const category of categories) {
    const itemId = await stores.getStore(category).loadDocumentItemId(docId);
    if (itemId) return { document, category, itemId, charCounts: new Map() };
  }
  return { document, charCounts: new Map() };
}
