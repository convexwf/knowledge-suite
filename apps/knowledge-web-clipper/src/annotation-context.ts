import type { KnowledgeApiClient } from "./api-client.js";
import { annotationTextRef } from "./annotation-utils.js";
import {
  getCachedAnnotationContext,
  getReaderItemCacheKey,
  peekCachedReaderItem,
  putCachedAnnotationContext
} from "./reader-cache.js";
import type { Annotation, AnnotationContext, KnowledgeDocument } from "./types.js";

export function annotationContextKey(scope: string, itemId: string, annotation: Annotation): string {
  return JSON.stringify([scope, itemId, annotation.doc_id, annotation.annotation_id, annotation.updated_at]);
}

export async function readAnnotationContext(
  client: KnowledgeApiClient,
  scope: string,
  itemId: string,
  annotation: Annotation,
  signal: AbortSignal
): Promise<AnnotationContext | undefined> {
  if (annotation.orphaned) return undefined;
  const item = await peekCachedReaderItem(getReaderItemCacheKey(scope, itemId));
  const document = item?.bootstrap.document;
  if (document?.doc_id === annotation.doc_id) {
    const context = contextFromDocument(document, annotation);
    if (context) return context;
  }
  const key = annotationContextKey(scope, itemId, annotation);
  const cached = await getCachedAnnotationContext(key);
  if (matchesAnchor(cached, annotation)) return cached;
  try {
    const context = await client.annotationContext(itemId, annotation.annotation_id, annotation.doc_id, signal);
    if (!matchesAnchor(context, annotation)) return undefined;
    await putCachedAnnotationContext(key, context);
    return context;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("404") && error.message.includes("annotation_context_not_found")) {
      return undefined;
    }
    throw error;
  }
}

function matchesAnchor(context: AnnotationContext | undefined, annotation: Annotation): context is AnnotationContext {
  return context?.docId === annotation.doc_id && context.sectionId === annotation.section_id;
}

function contextFromDocument(document: KnowledgeDocument, annotation: Annotation): AnnotationContext | undefined {
  const { sections } = document;
  const index = sections.findIndex(section => section.section_id === annotation.section_id);
  if (index < 0) return undefined;
  let headingIndex = index;
  while (headingIndex >= 0 && sections[headingIndex].type !== "heading") --headingIndex;

  const target = sectionText(sections[index]);
  const quote = annotationTextRef(annotation);
  const quoteIndex = quote ? target.indexOf(quote) : -1;
  const start = quoteIndex > 500 && target.length > 1200 ? quoteIndex - 350 : 0;
  const before = sectionText(sections[index - 1]);
  return {
    docId: document.doc_id,
    sectionId: annotation.section_id,
    heading: excerpt(sectionText(sections[headingIndex]), 150),
    before: excerpt(before, 450, Math.max(0, before.length - 450)),
    target: excerpt(target, 1200, start),
    after: excerpt(sectionText(sections[index + 1]), 450)
  };
}

function sectionText(section: KnowledgeDocument["sections"][number] | undefined): string {
  if (!section) return "";
  if (section.type === "list") {
    return (section.items ?? []).map(item => typeof item === "string" ? item : [item.text, ...(item.items ?? [])].join(" ")).join("\n").trim();
  }
  if (section.type === "table") {
    return (section.rows ?? []).map(row => Array.isArray(row) ? row.map(String).join(" | ") : String(row)).join("\n").trim();
  }
  if (section.type === "figure") {
    return [section.content, ...(section.assets ?? []).flatMap(asset => [asset.alt, asset.caption])].filter(Boolean).join("\n").trim();
  }
  return (section.content ?? "").trim();
}

function excerpt(value: string, limit: number, start = 0): string {
  return (start > 0 ? "…" : "") + value.slice(start, start + limit) + (value.length > start + limit ? "…" : "");
}
