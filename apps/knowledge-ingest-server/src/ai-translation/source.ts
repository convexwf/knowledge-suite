import type {
  DocumentSection,
  KnowledgeDocument,
  TranslationSourceResponse,
  TranslationSourceSection,
} from "@uknowledge/knowledge-schema";
import { normalizeTargetLang } from "@uknowledge/knowledge-schema";
import { detectDocumentLanguage, sectionLanguageText, shouldTranslateText } from "./language.js";
import { sectionKey } from "./planner.js";
import { serializeTranslationSection } from "./serialize.js";

const DEFAULT_MAX_CHARS = 80_000;
const MAX_CHARS_LIMIT = 200_000;
const DEFAULT_CONTEXT_CHARS = 2_000;
const MAX_CONTEXT_CHARS = 10_000;

export class TranslationSourceError extends Error {
  constructor(
    readonly code: "section_not_found" | "section_not_translatable",
    message: string
  ) {
    super(message);
    this.name = "TranslationSourceError";
  }
}

export interface TranslationSourceOptions {
  targetLang?: string;
  maxChars?: number;
  cursor?: number;
  sectionIds?: string[];
  contextChars?: number;
}

interface SourceCandidate extends TranslationSourceSection {
  headingPath: string[];
}

function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value == null || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.round(value), min), max);
}

function sectionHeadingPath(
  stack: Array<{ level: number; text: string }>
): string[] {
  return stack.map((frame) => frame.text);
}

function isTranslatableCandidate(
  section: DocumentSection,
  serialized: string,
  targetLang: string
): boolean {
  if (!serialized.trim()) return false;
  const text = sectionLanguageText(section);
  if (!text.trim()) return false;
  return shouldTranslateText(text, targetLang);
}

/**
 * Builds a compact, section-addressed source view for external translation
 * agents. Chunks end on section boundaries and never truncate a single section.
 */
export function buildTranslationSource(
  document: KnowledgeDocument,
  itemId: string | null,
  options: TranslationSourceOptions = {}
): TranslationSourceResponse {
  const targetLang = normalizeTargetLang(options.targetLang);
  const maxChars = clamp(options.maxChars, DEFAULT_MAX_CHARS, 1_000, MAX_CHARS_LIMIT);
  const contextChars = clamp(options.contextChars, DEFAULT_CONTEXT_CHARS, 0, MAX_CONTEXT_CHARS);
  const requestedIds = options.sectionIds?.map((id) => id.trim()).filter(Boolean) ?? [];
  const requested = requestedIds.length > 0 ? new Set(requestedIds) : null;
  const sectionById = new Map<string, { section: DocumentSection; index: number }>();

  document.sections.forEach((section, index) => {
    sectionById.set(sectionKey(section, index), { section, index });
  });

  if (requested) {
    for (const id of requested) {
      const entry = sectionById.get(id);
      if (!entry) {
        throw new TranslationSourceError("section_not_found", `Section ${id} was not found`);
      }
      const serialized = serializeTranslationSection(entry.section);
      if (!serialized || !isTranslatableCandidate(entry.section, serialized, targetLang)) {
        throw new TranslationSourceError(
          "section_not_translatable",
          `Section ${id} has no translatable text`
        );
      }
    }
  }

  const candidates: SourceCandidate[] = [];
  const outline: TranslationSourceResponse["outline"] = [];
  const headingStack: Array<{ level: number; text: string }> = [];

  document.sections.forEach((section, index) => {
    const key = sectionKey(section, index);
    if (section.type === "heading") {
      const level = Math.min(Math.max(section.level ?? 2, 1), 6);
      while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
        headingStack.pop();
      }
      const title = (section.content ?? "").trim();
      if (title) {
        headingStack.push({ level, text: title });
        outline.push({ sectionId: key, index, level, title });
      }
    }
    if (requested && !requested.has(key)) return;
    const serialized = serializeTranslationSection(section);
    if (!serialized || !isTranslatableCandidate(section, serialized, targetLang)) return;
    candidates.push({
      sectionId: key,
      index,
      type: section.type,
      level: section.type === "heading" ? Math.min(Math.max(section.level ?? 2, 1), 6) : null,
      headingPath: sectionHeadingPath(headingStack),
      sourceChars: serialized.length,
      markdown: serialized,
    });
  });

  const totalChars = candidates.reduce((sum, candidate) => sum + candidate.sourceChars, 0);
  const cursorIndex = options.cursor != null && Number.isFinite(options.cursor)
    ? Math.max(0, Math.floor(options.cursor))
    : 0;
  let start = candidates.findIndex((candidate) => candidate.index >= cursorIndex);
  if (start < 0) start = candidates.length;

  const selected: SourceCandidate[] = [];
  let selectedChars = 0;
  let next: number | null = null;
  for (let index = start; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    if (selected.length > 0 && selectedChars + candidate.sourceChars > maxChars) {
      next = candidate.index;
      break;
    }
    selected.push(candidate);
    selectedChars += candidate.sourceChars;
  }
  if (selected.length === 0 && candidates.length > 0 && start < candidates.length) {
    // A single section larger than maxChars is still returned whole.
    selected.push(candidates[start]);
    next = candidates[start + 1]?.index ?? null;
  }

  let contextBefore = "";
  if (contextChars > 0 && start > 0) {
    const pieces: string[] = [];
    let used = 0;
    for (let index = start - 1; index >= 0 && used < contextChars; index -= 1) {
      const piece = candidates[index].markdown;
      const remaining = contextChars - used;
      if (piece.length <= remaining) {
        pieces.unshift(piece);
        used += piece.length;
      } else {
        pieces.unshift(piece.slice(Math.max(0, piece.length - remaining)));
        used = contextChars;
      }
    }
    contextBefore = pieces.join("\n\n");
  }

  return {
    schemaVersion: 1,
    docId: document.doc_id,
    itemId,
    sourceLang: detectDocumentLanguage(document),
    targetLang,
    totalSections: candidates.length,
    totalChars,
    complete: next === null,
    nextCursor: next === null ? null : String(next),
    outline,
    contextBefore,
    sections: selected.map((candidate) => ({
      sectionId: candidate.sectionId,
      index: candidate.index,
      type: candidate.type,
      level: candidate.level,
      headingPath: candidate.headingPath,
      sourceChars: candidate.sourceChars,
      markdown: candidate.markdown,
    })),
  };
}
