import type { FastifyInstance } from "fastify";
import { PassThrough } from "node:stream";
import { isValidTargetLang, normalizeTargetLang } from "@uknowledge/knowledge-schema";
import { z } from "zod";

export type StoreChange =
  | { topic: "annotations"; docId: string | null }
  | { topic: "translations"; docId: string | null; targetLang: string | null };

const topic = z.enum(["annotations", "translations"]);
const subscriptionQuery = z.object({
  topic: z.union([topic, z.array(topic).min(1)]),
  docId: z.string().trim().min(1).optional(),
  category: z.string().min(1).optional(),
  target_lang: z.string().refine(isValidTargetLang).optional(),
});

interface Subscription {
  docId: string | null;
  targetLang?: string;
  stream: PassThrough;
}

function frame(event: string, data: object): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export class ChangeEvents {
  private readonly subscribers = new Map<string, Set<Subscription>>();

  register(app: FastifyInstance, translationsEnabled: boolean, currentCategory: () => string): void {
    app.get("/api/events", (request, reply) => {
      const parsed = subscriptionQuery.safeParse(request.query);
      if (!parsed.success) return reply.code(400).send({ error: "invalid_subscription" });
      const { topic, docId, target_lang } = parsed.data;
      const topics = new Set(Array.isArray(topic) ? topic : [topic]);
      if (topics.has("translations") && (!docId || !target_lang)) {
        return reply.code(400).send({ error: "translations_require_doc_and_language" });
      }
      if (!translationsEnabled) topics.delete("translations");
      if (!topics.size) return reply.code(409).send({ error: "topic_disabled" });

      const category = currentCategory();
      const targetLang = topics.has("translations") ? normalizeTargetLang(target_lang) : undefined;
      const stream = new PassThrough();
      const subscription = { docId: docId ?? null, targetLang, stream };
      const keys = [...topics].map(topic => `${category}/${topic}`);
      for (const key of keys) {
        const group = this.subscribers.get(key) ?? new Set<Subscription>();
        group.add(subscription);
        this.subscribers.set(key, group);
      }
      const heartbeat = setInterval(() => {
        if (!stream.write(": heartbeat\n\n")) stream.destroy();
      }, 20_000).unref();
      reply.raw.once("close", () => stream.destroy());
      stream.once("close", () => {
        clearInterval(heartbeat);
        for (const key of keys) {
          const group = this.subscribers.get(key);
          group?.delete(subscription);
          if (!group?.size) this.subscribers.delete(key);
        }
      });
      stream.write(frame("ready", { topics: [...topics], category, docId: subscription.docId, targetLang }));
      return reply.type("text/event-stream")
        .header("cache-control", "no-store, no-transform")
        .header("x-accel-buffering", "no")
        .send(stream);
    });
    app.addHook("preClose", async () => {
      for (const group of this.subscribers.values()) {
        for (const { stream } of group) if (!stream.writableEnded) stream.end();
      }
    });
  }

  publish(category: string, change: StoreChange): void {
    const group = this.subscribers.get(`${category}/${change.topic}`);
    if (!group) return;
    const { topic, ...scope } = change;
    const message = frame(`${topic}.changed`, { category, ...scope });
    for (const { docId, targetLang, stream } of group) {
      if (docId && change.docId && docId !== change.docId) continue;
      if (change.topic === "translations" && change.targetLang && targetLang !== change.targetLang) continue;
      if (!stream.writableEnded && !stream.destroyed && !stream.write(message)) stream.destroy();
    }
  }
}
