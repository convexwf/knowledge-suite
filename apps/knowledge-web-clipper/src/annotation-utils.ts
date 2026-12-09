import type { Annotation, AnnotationType } from "./types.js";

export function annotationKind(annotation: Annotation): AnnotationType {
  if (annotation.type === "highlight" && annotation.note?.trim()) {
    return "note";
  }
  return annotation.type;
}

export function annotationHasNote(annotation: Annotation): boolean {
  return annotationKind(annotation) === "note";
}

export function annotationTodoDone(annotation: Annotation): boolean {
  return annotation.type === "todo" && annotation.status === "done";
}

export function annotationTextRef(annotation: Annotation): string | undefined {
  return annotation.type === "highlight" || annotation.type === "note" || annotation.type === "todo"
    ? annotation.text_ref
    : undefined;
}

export function annotationNoteText(annotation: Annotation): string {
  return annotation.type === "highlight"
    ? (annotation.note ?? "")
    : annotation.type === "note" || annotation.type === "todo" || annotation.type === "summary"
      ? annotation.note
      : "";
}

export function annotationKindLabel(kind: AnnotationType | string): string {
  switch (kind) {
    case "highlight":
      return "Highlight";
    case "note":
      return "Note";
    case "todo":
      return "Todo";
    case "summary":
      return "Summary";
    case "tag":
      return "Tag";
    case "bookmark":
      return "Bookmark";
    default:
      return kind;
  }
}

export function annotationKindIcon(kind: AnnotationType | string, done = false): string {
  switch (kind) {
    case "highlight":
      return "◆";
    case "note":
      return "✎";
    case "todo":
      return done ? "☑" : "☐";
    case "summary":
      return "◈";
    case "tag":
      return "#";
    case "bookmark":
      return "★";
    default:
      return "•";
  }
}
