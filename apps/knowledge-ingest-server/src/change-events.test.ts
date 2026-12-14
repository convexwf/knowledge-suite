import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildServer } from "./server.js";
import { KnowledgeStore } from "./store.js";

const headers = { authorization: "Bearer subscription-test" };
let storeRoot: string;
let app: Awaited<ReturnType<typeof buildServer>>;
beforeEach(async () => { storeRoot = await mkdtemp(join(tmpdir(), "suite-events-")); });
afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
  await rm(storeRoot, { recursive: true, force: true });
});

async function start(enabled: boolean) {
  app = await buildServer({
    host: "127.0.0.1", port: 0, token: "subscription-test", storeRoot, search: "off",
    fetchTimeoutMs: 1000, maxHtmlBytes: 100000,
    translation: { enabled, model: "external", targetLang: "zh-CN", partChars: 2200,
      maxPartSections: 8, minPartChars: 300, oversizeSplitFactor: 1.8, concurrency: 1, promptVersion: "v1" }
  });
  return app.listen({ host: "127.0.0.1", port: 0 });
}

it("negotiates enabled topics after authentication and category validation", async () => {
  const origin = await start(false);
  const query = "/api/events?topic=translations&target_lang=zh-CN&docId=book";
  expect((await app.inject(query)).statusCode).toBe(401);
  for (const url of ["/api/events", "/api/events?topic=unknown", "/api/events?topic=translations", query + "&category=missing"]) {
    expect((await app.inject({ url, headers })).statusCode).toBe(400);
  }
  expect((await app.inject({ url: query, headers })).statusCode).toBe(409);
  const stream = await fetch(origin + query + "&topic=annotations", { headers });
  expect(stream.headers.get("x-accel-buffering")).toBe("no");
  const body = stream.text();
  await app.close();
  expect(await body).toContain('data: {"topics":["annotations"],"category":"default","docId":"book"}');
});

it("publishes committed writes once, filtered by category, topic, document and language", async () => {
  const origin = await start(true);
  const payload = { category: "bot", provider: "catbus", platform: "x", itemId: "events", url: "https://example.org/book",
    title: "Sections", language: "en", markdown: "# Sections\n\nFirst paragraph.\n\nSecond paragraph." };
  const imported = await app.inject({ method: "POST", url: "/api/import/structured", headers, payload });
  expect(imported.statusCode).toBe(200);
  const { document, knowledgeItem } = imported.json();
  const base = "/api/items/" + encodeURIComponent(knowledgeItem.itemId);
  const stream = (query: string) => fetch(origin + "/api/events?" + query, { headers });
  const common = "topic=annotations&topic=translations&category=bot&docId=" + document.doc_id;
  const responses = await Promise.all([
    stream(common + "&target_lang=zh-CN"), stream(common + "&target_lang=ja"),
    stream("topic=annotations&category=bot"), stream("topic=annotations"),
    stream("topic=annotations&category=bot&docId=other")
  ]);
  const bodies = responses.map(response => response.text());
  const ids = document.sections.slice(0, 2).map((section: { section_id: string }) => section.section_id);
  const units = ids.map((id: string) => ({ section_ids: [id], markdown: "中文译文" }));
  const write = (payload: object) => app.inject({ method: "PUT", url: base + "/translations/units?category=bot", headers, payload });
  expect((await write({ target_lang: "zh-CN", units })).statusCode).toBe(200);
  expect((await write({ target_lang: "ja", units })).statusCode).toBe(200);
  const db = new DatabaseSync(join(storeRoot, "index", "bot", "bot.main.sqlite3"));
  try {
    db.exec(`CREATE TRIGGER fail_delete BEFORE DELETE ON translations WHEN OLD.target_lang = 'ja'
      BEGIN SELECT RAISE(ABORT, 'test rollback after deleting parts'); END`);
    const rolledBack = await app.inject({ method: "DELETE", url: base + "/translations?category=bot&target_lang=ja", headers });
    expect(rolledBack.statusCode).toBe(500);
    const restored = await app.inject({ url: base + "/translations?category=bot&target_lang=ja", headers });
    expect(restored.json().parts).toHaveLength(2);
  } finally {
    db.close();
  }
  const simultaneous = await Promise.all(units.map((unit: { section_ids: string[] }, i: number) =>
    write({ target_lang: "en", units: [{ ...unit, markdown: `Concurrent edit ${i}` }] })));
  expect(simultaneous.map(response => response.statusCode)).toEqual([200, 200]);
  const merged = await app.inject({ url: base + "/translations?category=bot&target_lang=en", headers });
  expect(merged.json().parts).toHaveLength(2);
  expect((await write({ target_lang: "zh-CN", units: [{ section_ids: ["missing"], markdown: "Rejected" }] })).statusCode).toBe(404);
  vi.spyOn(KnowledgeStore.prototype, "updateTranslationAggregate").mockRejectedValueOnce(new Error("after parts committed"));
  expect((await write({ target_lang: "zh-CN", units })).statusCode).toBe(500);
  for (const id of ["missing", ...ids]) {
    const result = await app.inject({ method: "DELETE", url: base + "/translations/units?category=bot&target_lang=zh-CN&section_ids=" + id, headers });
    expect(result.statusCode).toBe(200);
  }
  const annotation = { annotation_id: randomUUID(), doc_id: document.doc_id, section_id: ids[0], type: "todo",
    status: "open", note: "write note", created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
  const annotations = base + "/annotations?category=bot";
  expect((await app.inject({ method: "POST", url: annotations, headers, payload: annotation })).statusCode).toBe(200);
  const snapshot = (await app.inject({ url: annotations, headers })).json().annotations[0];
  expect((await app.inject({ method: "POST", url: "/api/documents/" + document.doc_id + "/annotations?category=bot",
    headers, payload: { ...annotation, type: "note", note: "converted" } })).statusCode).toBe(200);
  const stale = { ...headers, "if-match": JSON.stringify(snapshot.updated_at) };
  expect((await app.inject({ method: "POST", url: annotations, headers: stale, payload: annotation })).statusCode).toBe(412);
  expect((await app.inject({ method: "DELETE", url: base + "/annotations/" + annotation.annotation_id + "?category=bot", headers: stale })).statusCode).toBe(412);
  await app.close();
  const events = (await Promise.all(bodies)).map(body => [...body.matchAll(/^event: (.+)$/gm)].map(m => m[1]));
  const t = "translations.changed", a = "annotations.changed";
  expect(events).toEqual([["ready", t, t, t, t, a, a], ["ready", t, a, a], ["ready", a, a], ["ready"], ["ready"]]);
});
