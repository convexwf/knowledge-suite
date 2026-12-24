import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ReadingActivityEvent,
  ReadingActivityMetrics,
  ReadingActivityQuery,
  ReadingActivityRange,
  ReadingActivityResult,
  ReadingActivityStats
} from "@uknowledge/knowledge-schema";

interface BlockRow {
  category: string;
  item_id: string;
  doc_id: string;
  section_index: number;
  char_count: number;
  occurred_at: number;
  first_read_at: number;
}

interface SpanRow {
  category: string;
  item_id: string;
  start_at: number;
  end_at: number;
}

interface Accumulator {
  metrics: ReadingActivityMetrics;
  blocks: Set<string>;
  items: Set<string>;
  spanEnd: number;
}

function accumulator(): Accumulator {
  return {
    metrics: { readChars: 0, readBlocks: 0, newChars: 0, newBlocks: 0, readItems: 0, activeMs: 0 },
    blocks: new Set(),
    items: new Set(),
    spanEnd: 0
  };
}

function addBlock(
  target: Accumulator, range: ReadingActivityRange, block: BlockRow, itemKey: string, blockKey: string
): void {
  if (target.blocks.has(blockKey)) return;
  target.blocks.add(blockKey);
  target.items.add(itemKey);
  target.metrics.readItems = target.items.size;
  target.metrics.readBlocks += 1;
  target.metrics.readChars += block.char_count;
  if (block.first_read_at >= range.from && block.first_read_at < range.to) {
    target.metrics.newBlocks += 1;
    target.metrics.newChars += block.char_count;
  }
}

// Inputs are ordered by start time, so only the current union endpoint is needed.
function addSpan(target: Accumulator, range: ReadingActivityRange, span: SpanRow): void {
  const start = Math.max(range.from, span.start_at, target.spanEnd);
  const end = Math.min(range.to, span.end_at);
  if (start >= end) return;
  target.metrics.activeMs += end - start;
  target.spanEnd = end;
}

function findBucket(buckets: ReadingActivityRange[], time: number): number {
  let low = 0;
  let high = buckets.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (buckets[middle].to <= time) low = middle + 1;
    else high = middle;
  }
  return low;
}

export class ReadingActivityStore {
  private database?: DatabaseSync;

  constructor(private readonly root: string) {}

  close(): void {
    this.database?.close();
    this.database = undefined;
  }

  append(events: ReadingActivityEvent[], receivedAt: number): ReadingActivityResult[] {
    if (!events.length) return [];
    const db = this.open();
    const existingEvent = db.prepare(`
      SELECT payload_hash FROM reading_events WHERE event_id = ?
      UNION ALL SELECT payload_hash FROM reading_active_spans WHERE event_id = ?
    `);
    const existingBlock = db.prepare(`
      SELECT char_count, section_type FROM reading_blocks
      WHERE category = ? AND item_id = ? AND doc_id = ? AND section_index = ?
    `);
    const saveBlock = db.prepare(`
      INSERT INTO reading_blocks VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(category, item_id, doc_id, section_index)
      DO UPDATE SET first_read_at = min(first_read_at, excluded.first_read_at)
    `);
    const saveEvent = db.prepare("INSERT INTO reading_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    const saveSpan = db.prepare("INSERT INTO reading_active_spans VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    db.exec("BEGIN IMMEDIATE");
    try {
      const results = events.map((event): ReadingActivityResult => {
        const { eventId, category, itemId, docId } = event;
        const payloadHash = createHash("sha256").update(JSON.stringify(event)).digest("hex");
        const prior = existingEvent.get(eventId, eventId);
        if (prior) {
          return prior.payload_hash === payloadHash
            ? { eventId, status: "duplicate" }
            : { eventId, status: "rejected", reason: "event_id_conflict" };
        }
        if (event.type === "active_span") {
          saveSpan.run(eventId, category, itemId, docId, event.startAt, event.endAt, receivedAt, payloadHash);
        } else {
          const key = [category, itemId, docId, event.sectionIndex] as const;
          const block = existingBlock.get(...key);
          if (block && (block.char_count !== event.charCount || block.section_type !== event.sectionType)) {
            return { eventId, status: "rejected", reason: "block_snapshot_conflict" };
          }
          saveBlock.run(...key, event.sectionId, event.sectionType, event.charCount, event.occurredAt);
          saveEvent.run(eventId, ...key, event.occurredAt, event.ruleVersion, receivedAt, payloadHash);
        }
        return { eventId, status: "accepted" };
      });
      db.exec("COMMIT");
      return results;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  stats(query: ReadingActivityQuery, buckets: ReadingActivityRange[]): ReadingActivityStats {
    const db = this.open();
    const total = accumulator();
    const bucketData = buckets.map(accumulator);
    const items = new Map<string, { category: string; itemId: string; data: Accumulator }>();
    const itemFor = (row: BlockRow | SpanRow, key: string): Accumulator => {
      let item = items.get(key);
      if (!item) {
        item = { category: row.category, itemId: row.item_id, data: accumulator() };
        items.set(key, item);
      }
      return item.data;
    };
    const categoryParam = query.category ? [query.category] : [];
    db.exec("BEGIN");
    try {
      const blocks = db.prepare(`
        SELECT e.category, e.item_id, e.doc_id, e.section_index, e.occurred_at, b.char_count, b.first_read_at
        FROM reading_events e JOIN reading_blocks b USING (category, item_id, doc_id, section_index)
        WHERE e.occurred_at >= ? AND e.occurred_at < ? ${query.category ? "AND e.category = ?" : ""}
      `).iterate(query.from, query.to, ...categoryParam) as Iterable<BlockRow>;
      for (const row of blocks) {
        const itemKey = JSON.stringify([row.category, row.item_id]);
        const blockKey = JSON.stringify([row.category, row.item_id, row.doc_id, row.section_index]);
        addBlock(total, query, row, itemKey, blockKey);
        addBlock(itemFor(row, itemKey), query, row, itemKey, blockKey);
        const index = findBucket(buckets, row.occurred_at);
        addBlock(bucketData[index], buckets[index], row, itemKey, blockKey);
      }
      const spans = db.prepare(`
        SELECT category, item_id, start_at, end_at FROM reading_active_spans
        WHERE start_at >= ? AND start_at < ? AND end_at > ? ${query.category ? "AND category = ?" : ""}
        ORDER BY start_at
      `).iterate(query.from - 15_000, query.to, query.from, ...categoryParam) as Iterable<SpanRow>;
      for (const span of spans) {
        const itemKey = JSON.stringify([span.category, span.item_id]);
        addSpan(total, query, span);
        addSpan(itemFor(span, itemKey), query, span);
        for (let index = findBucket(buckets, span.start_at);
             index < buckets.length && buckets[index].from < span.end_at; index++) {
          addSpan(bucketData[index], buckets[index], span);
        }
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    const sorted = [...items.values()].sort((a, b) =>
      b.data.metrics.readChars - a.data.metrics.readChars
      || a.category.localeCompare(b.category) || a.itemId.localeCompare(b.itemId)
    );
    return {
      totals: total.metrics,
      buckets: buckets.map((range, index) => ({ ...range, ...bucketData[index].metrics })),
      itemCount: sorted.length,
      items: sorted.slice(query.offset, query.offset + query.limit).map(({ category, itemId, data }) =>
        ({ category, itemId, ...data.metrics }))
    };
  }

  private open(): DatabaseSync {
    if (this.database) return this.database;
    const directory = join(this.root, "activity");
    mkdirSync(directory, { recursive: true });
    const db = new DatabaseSync(join(directory, "reading.sqlite3"));
    try {
      db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; BEGIN IMMEDIATE");
      const version = db.prepare("PRAGMA user_version").get()?.user_version;
      if (version === 0) {
        db.exec(`
          CREATE TABLE reading_blocks (
            category TEXT NOT NULL, item_id TEXT NOT NULL, doc_id TEXT NOT NULL, section_index INTEGER NOT NULL,
            section_id TEXT, section_type TEXT NOT NULL, char_count INTEGER NOT NULL, first_read_at INTEGER NOT NULL,
            PRIMARY KEY (category, item_id, doc_id, section_index)
          ) STRICT;
          CREATE TABLE reading_events (
            event_id TEXT PRIMARY KEY, category TEXT NOT NULL, item_id TEXT NOT NULL, doc_id TEXT NOT NULL,
            section_index INTEGER NOT NULL, occurred_at INTEGER NOT NULL, rule_version INTEGER NOT NULL,
            received_at INTEGER NOT NULL, payload_hash TEXT NOT NULL,
            FOREIGN KEY (category, item_id, doc_id, section_index)
              REFERENCES reading_blocks(category, item_id, doc_id, section_index)
          ) STRICT;
          CREATE INDEX reading_events_time ON reading_events(occurred_at);
          CREATE INDEX reading_events_category_time ON reading_events(category, occurred_at);
          CREATE TABLE reading_active_spans (
            event_id TEXT PRIMARY KEY, category TEXT NOT NULL, item_id TEXT NOT NULL, doc_id TEXT NOT NULL,
            start_at INTEGER NOT NULL, end_at INTEGER NOT NULL, received_at INTEGER NOT NULL, payload_hash TEXT NOT NULL
          ) STRICT;
          CREATE INDEX reading_active_spans_time ON reading_active_spans(start_at);
          CREATE INDEX reading_active_spans_category_time ON reading_active_spans(category, start_at);
          PRAGMA user_version = 1;
        `);
      } else if (version !== 1) {
        throw new Error(`Unsupported reading activity schema version: ${String(version)}`);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.close();
      throw error;
    }
    this.database = db;
    return db;
  }
}
