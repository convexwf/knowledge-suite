import { annotationKind, annotationNoteText, annotationTextRef, annotationTodoDone } from "./annotation-utils.js";
import { isVisibleTranslationPart } from "./translation-layout.js";
import type { Annotation, AnnotationItemSummary, AnnotationType, TranslationBundleResponse } from "./types.js";

export interface DisplayValue {
  kind: AnnotationType | "translation" | "index";
  value: string;
}
export type DisplaySnapshot = Map<string, DisplayValue>;
export interface DisplayChange {
  before?: DisplayValue;
  after?: DisplayValue;
}

// Compare what the page displays. The server assigns its own write timestamp.
export function annotationValue(a: Annotation): DisplayValue {
  const color = a.type === "highlight" || a.type === "note" ? a.color ?? a.created_by?.color : undefined;
  return { kind: annotationKind(a), value: JSON.stringify([
    a.section_id, annotationTextRef(a) ?? "", annotationNoteText(a), annotationTodoDone(a),
    a.type === "tag" || a.type === "bookmark" ? a.label : undefined,
    a.type === "summary" ? a.ai_model : undefined, color, a.created_by?.name?.trim(),
    Boolean(a.orphaned), a.orphaned_at
  ]) };
}

export function annotationSnapshot(annotations: Annotation[]): DisplaySnapshot {
  return new Map(annotations.map(a => [`annotation:${a.annotation_id}`, annotationValue(a)]));
}

export function translationSnapshot(bundle: TranslationBundleResponse | undefined): DisplaySnapshot {
  const snapshot: DisplaySnapshot = new Map();
  for (const part of bundle?.parts ?? []) {
    if (!isVisibleTranslationPart(part)) continue;
    // A translated unit may cover several source sections, even when the reader groups units together.
    snapshot.set(`translation:${JSON.stringify(part.sectionIds)}`, {
      kind: "translation", value: JSON.stringify([part.content, bundle?.plan.stale || part.status === "stale"])
    });
  }
  return snapshot;
}

export function overviewSnapshot(items: AnnotationItemSummary[], detailItemId: string | null): DisplaySnapshot {
  const snapshot: DisplaySnapshot = new Map();
  for (const item of items) {
    if (item.itemId === detailItemId) continue; // The detail snapshot can describe the actual change.
    snapshot.set(`index:${item.itemId}`, { kind: "index", value: JSON.stringify([
      item.docId, item.displayTitle ?? item.title, item.count, Object.entries(item.types).sort()
    ]) });
  }
  return snapshot;
}

export function sameDisplayValue(left?: DisplayValue, right?: DisplayValue): boolean {
  return left?.kind === right?.kind && left?.value === right?.value;
}

export function describeChanges(changes: Iterable<DisplayChange>): string {
  let converted = 0, updated = 0, removed = 0;
  let updatedTranslations = 0, removedTranslations = 0;
  let indexChanged = false;
  for (const { before, after } of changes) {
    const kind = (after ?? before)?.kind;
    if (kind === "index") indexChanged = true;
    else if (kind === "translation") {
      if (after) updatedTranslations++;
      else removedTranslations++;
    } else if (before?.kind === "todo" && after?.kind === "note") converted++;
    else if (after) updated++;
    else removed++;
  }
  const messages: string[] = [];
  if (converted) messages.push(`${converted} 条 Todo 已转为 Note`);
  if (updated) messages.push(`已更新 ${updated} 条标注`);
  if (removed) messages.push(`已移除 ${removed} 条标注`);
  if (updatedTranslations) messages.push(`已更新 ${updatedTranslations} 段译文`);
  if (removedTranslations) messages.push(`已移除 ${removedTranslations} 段译文`);
  if (indexChanged) messages.push("标注总览已更新");
  return messages.join(" · ");
}
