import type { DocumentSection, KnowledgeDocument } from "@uknowledge/knowledge-schema";
import { sectionToText } from "./chunks.js";

function text(section: DocumentSection | undefined): string {
  if (!section) return "";
  return section.type === "heading" ? (section.content ?? "").trim() : sectionToText(section);
}

function excerpt(value: string, limit: number, start = 0): string {
  return (start > 0 ? "…" : "") + value.slice(start, start + limit) + (value.length > start + limit ? "…" : "");
}

export function buildAnnotationContext(
  document: KnowledgeDocument,
  annotation: { section_id: string; text_ref: string | null }
) {
  const { sections } = document;
  const index = sections.findIndex(section => section.section_id === annotation.section_id);
  if (index < 0) return undefined;
  const target = text(sections[index]);
  const quote = annotation.text_ref;
  const quoteIndex = quote ? target.indexOf(quote) : -1;
  const start = quoteIndex > 500 && target.length > 1200 ? quoteIndex - 350 : 0;
  let headingIndex = index;
  while (headingIndex >= 0 && sections[headingIndex].type !== "heading") --headingIndex;
  const before = text(sections[index - 1]);
  return {
    docId: document.doc_id,
    sectionId: annotation.section_id,
    heading: excerpt(text(sections[headingIndex]), 150),
    before: excerpt(before, 450, Math.max(0, before.length - 450)),
    target: excerpt(target, 1200, start),
    after: excerpt(text(sections[index + 1]), 450)
  };
}
