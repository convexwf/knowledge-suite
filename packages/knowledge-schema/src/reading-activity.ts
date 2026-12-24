import { z } from "zod";
import { readingSectionTypes } from "./reading-activity-text.js";

export const ReadingActivityCategorySchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const timestamp = z.number().int().min(0).max(253402300799999);
const queryTimestamp = z.union([z.string().regex(/^\d+$/).transform(Number), z.number()]).pipe(timestamp);
const subject = z.object({
  eventId: z.uuid(),
  category: ReadingActivityCategorySchema,
  itemId: z.string().min(1).max(512),
  docId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
});

export const ReadingActivityEventSchema = z.discriminatedUnion("type", [
  subject.extend({
    type: z.literal("block_read"),
    occurredAt: timestamp,
    sectionIndex: z.number().int().min(0).max(1_000_000),
    sectionId: z.string().max(512).nullable(),
    sectionType: z.enum(readingSectionTypes),
    charCount: z.number().int().min(1).max(10_000_000),
    ruleVersion: z.literal(1)
  }),
  subject.extend({ type: z.literal("active_span"), startAt: timestamp, endAt: timestamp })
]);

export const ReadingActivityBatchSchema = z.object({
  schemaVersion: z.literal(1),
  events: z.array(z.unknown()).min(1).max(100)
});

export const ReadingActivityQuerySchema = z.object({
  from: queryTimestamp,
  to: queryTimestamp,
  timeZone: z.string().min(1).max(100),
  bucket: z.enum(["hour", "day"]),
  category: ReadingActivityCategorySchema.optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(20)
}).refine((query) => query.from < query.to, { message: "from must be earlier than to" });

export type ReadingActivityEvent = z.infer<typeof ReadingActivityEventSchema>;
export type ReadingActivityQuery = z.infer<typeof ReadingActivityQuerySchema>;
export type ReadingActivityResult =
  | { eventId: string; status: "accepted" | "duplicate" }
  | { eventId: string | null; status: "rejected"; reason: string };

export interface ReadingActivityMetrics {
  readChars: number;
  readBlocks: number;
  newChars: number;
  newBlocks: number;
  readItems: number;
  activeMs: number;
}

export interface ReadingActivityRange {
  from: number;
  to: number;
}

export interface ReadingActivityStats {
  totals: ReadingActivityMetrics;
  buckets: Array<ReadingActivityRange & ReadingActivityMetrics>;
  items: Array<ReadingActivityMetrics & { category: string; itemId: string; title?: string }>;
  itemCount: number;
}
