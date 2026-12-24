import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readingCharCount, type ReadingActivityEvent } from "@uknowledge/knowledge-schema";
import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";
import { readingActivityBuckets } from "./reading-activity-time.js";
import { buildServer } from "./server.js";

describe("reading activity", () => {
  it("counts original letters and digits, nested lists, and table fallback", () => {
    expect(readingCharCount({ type: "paragraph", content: "读 [ABC](https://host/a) - 12 $$x^2$$" })).toBe(6);
    expect(readingCharCount({ type: "list", items: ["一", { text: "二", items: ["三"] }] })).toBe(3);
    expect(readingCharCount({ type: "table", rows: [["A", 9], [null, "乙"]], content: "忽略" })).toBe(3);
    expect(readingCharCount({ type: "table", rows: ["malformed"], content: "文" })).toBe(1);
    expect(readingCharCount({ type: "figure", content: "图" })).toBe(0);
  });

  it("keeps distinct repeated local hours and one local day across DST", () => {
    const query = {
      from: Date.parse("2026-11-01T04:00:00Z"),
      to: Date.parse("2026-11-02T05:00:00Z"),
      timeZone: "America/New_York", offset: 0, limit: 20
    };
    const hours = readingActivityBuckets({ ...query, bucket: "hour" });
    expect(hours).toHaveLength(25);
    expect(hours[1].from).toBe(Date.parse("2026-11-01T05:00:00Z"));
    expect(hours[2].from).toBe(Date.parse("2026-11-01T06:00:00Z"));
    expect(readingActivityBuckets({ ...query, bucket: "day" })).toEqual([{ from: query.from, to: query.to }]);
  });

  it("persists events, deduplicates retries and time ranges, and handles late first reads", async () => {
    const root = await mkdtemp(join(tmpdir(), "reading-activity-"));
    const config = { ...loadConfig(), storeRoot: root, token: "activity-test", categories: ["default", "work"], sync: undefined };
    let server: Awaited<ReturnType<typeof buildServer>> | undefined;
    try {
      server = await buildServer(config);
      const headers = { authorization: "Bearer activity-test" };
      const from = Date.parse("2025-01-02T01:00:00Z");
      const boundary = from + 3_600_000;
      const to = boundary + 3_600_000;
      const subject = { itemId: "fixture-item", docId: "fixture-doc", category: "default" };
      const block = (index: number, occurredAt: number, charCount: number): ReadingActivityEvent => ({
        ...subject, eventId: randomUUID(), type: "block_read", occurredAt, sectionIndex: index,
        sectionId: `section-${index}`, sectionType: "paragraph", charCount, ruleVersion: 1
      });
      const span = (startAt: number, endAt: number): ReadingActivityEvent => ({
        ...subject, eventId: randomUUID(), type: "active_span", startAt, endAt
      });
      const first = block(0, from, 120);
      const repeat = block(0, boundary, 120);
      const statsUrl = `/api/reading-activity/stats?from=${from}&to=${to}&timeZone=Asia%2FShanghai&bucket=hour`;
      const post = async (events: ReadingActivityEvent[]) => {
        const response = await server!.inject({
          method: "POST", url: "/api/reading-activity/events", headers, payload: { schemaVersion: 1, events }
        });
        expect(response.statusCode).toBe(200);
        return response.json().results;
      };
      const read = async (url = statsUrl) => {
        const response = await server!.inject({ url, headers });
        expect(response.statusCode).toBe(200);
        return response.json();
      };

      expect((await server.inject({ url: statsUrl })).statusCode).toBe(401);
      expect(await post([repeat, repeat])).toEqual([
        { eventId: repeat.eventId, status: "accepted" }, { eventId: repeat.eventId, status: "duplicate" }
      ]);
      expect((await read()).buckets[1].newBlocks).toBe(1);

      await post([
        first, block(1, boundary, 80), block(2, to, 20),
        span(boundary - 1000, boundary + 2000), span(boundary, boundary + 3000)
      ]);
      const conflict = { ...repeat, occurredAt: boundary + 1 };
      expect(await post([conflict])).toEqual([
        { eventId: repeat.eventId, status: "rejected", reason: "event_id_conflict" }
      ]);
      const work = { ...block(0, boundary, 10), category: "work" };
      await post([work]);
      const result = await read(`${statsUrl}&category=default`);
      expect(result.totals).toEqual({
        readBlocks: 2, readChars: 200, newBlocks: 2, newChars: 200, readItems: 1, activeMs: 4000
      });
      expect(result.buckets).toMatchObject([
        { from, to: boundary, readBlocks: 1, readChars: 120, newBlocks: 1, newChars: 120, activeMs: 1000 },
        { from: boundary, to, readBlocks: 2, readChars: 200, newBlocks: 1, newChars: 80, activeMs: 3000 }
      ]);
      expect(result.items).toMatchObject([{ itemId: subject.itemId, readChars: 200 }]);
      await server.close();
      server = await buildServer(config);
      expect((await read()).totals).toMatchObject({ readBlocks: 3, readChars: 210, readItems: 2 });
    } finally {
      await server?.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
