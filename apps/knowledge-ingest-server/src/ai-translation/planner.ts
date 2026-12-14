import { createHash } from "node:crypto";
import type { DocumentSection, KnowledgeDocument } from "@uknowledge/knowledge-schema";
import { detectDocumentLanguage, shouldTranslateText, sectionLanguageText } from "./language.js";
import { serializeTranslationSection } from "./serialize.js";

export interface TranslationPlannerOptions {
  partChars: number;
  maxPartSections: number;
  minPartChars: number;
  oversizeSplitFactor: number;
  translateHeadings: boolean;
}

export interface TranslationPlanPart {
  partIndex: number;
  scopeSectionId: string | null;
  headingPath: string[];
  startSectionId: string;
  endSectionId: string;
  startSectionIndex: number;
  endSectionIndex: number;
  sectionIds: string[];
  sourceText: string;
  sourceHash: string;
  sourceChars: number;
  /** True when a code block or heading forced a hard boundary before this part. */
  hardBreakBefore: boolean;
}

export interface TranslationPlan {
  parts: TranslationPlanPart[];
  planHash: string;
  unitCount: number;
  sourceLang: string | null;
}

export const DEFAULT_TRANSLATION_PLANNER_OPTIONS: TranslationPlannerOptions = {
  partChars: 2_200,
  maxPartSections: 8,
  minPartChars: 300,
  oversizeSplitFactor: 1.8,
  translateHeadings: true,
};

interface HeadingFrame {
  level: number;
  text: string;
}

interface DraftPart {
  scopeSectionId: string | null;
  headingPath: string[];
  startSectionId: string;
  endSectionId: string;
  startSectionIndex: number;
  endSectionIndex: number;
  sectionIds: string[];
  texts: string[];
  chars: number;
  hardBreakBefore: boolean;
  hasHeadingPrefix: boolean;
}

export function sectionKey(section: DocumentSection, index: number): string {
  return section.section_id?.trim() || `idx:${index}`;
}

function sha256(input: string): string {
  return createHash("sha256").update(input, "utf-8").digest("hex");
}

function splitBySentences(text: string, targetChars: number): string[] {
  if (text.length <= targetChars) return [text];
  const sentences = text.match(/[^。！？.!?;；]+[。！？.!?;；]?/gu) ?? [text];
  const chunks: string[] = [];
  let current = "";
  for (const sentence of sentences) {
    if (current && current.length + sentence.length > targetChars) {
      chunks.push(current.trim());
      current = "";
    }
    current += sentence;
    while (current.length > targetChars * 1.5) {
      chunks.push(current.slice(0, targetChars).trim());
      current = current.slice(targetChars);
    }
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks.filter(Boolean);
}

function makePart(draft: DraftPart, scopePath: string[], partIndex: number): TranslationPlanPart {
  const sourceText = draft.texts.join("\n\n").trim();
  const sourceHash = sha256(`${sourceText}\n@@scope=${scopePath.join(" > ")}`);
  return {
    partIndex,
    scopeSectionId: draft.scopeSectionId,
    headingPath: [...draft.headingPath],
    startSectionId: draft.startSectionId,
    endSectionId: draft.endSectionId,
    startSectionIndex: draft.startSectionIndex,
    endSectionIndex: draft.endSectionIndex,
    sectionIds: [...draft.sectionIds],
    sourceText,
    sourceHash,
    sourceChars: draft.chars,
    hardBreakBefore: draft.hardBreakBefore,
  };
}

function planHashFor(parts: TranslationPlanPart[]): string {
  return sha256(JSON.stringify(parts.map((part) => ({
    partIndex: part.partIndex,
    sourceHash: part.sourceHash,
    sectionIds: part.sectionIds,
    startSectionIndex: part.startSectionIndex,
    endSectionIndex: part.endSectionIndex,
  }))));
}

/**
 * Pure function: no model calls and no persistence. Scopes follow the heading
 * stack. Headings are used as context for the first part of their scope but do
 * not consume the character budget. Code blocks force a hard boundary.
 */
export function planTranslation(
  document: KnowledgeDocument,
  targetLang: string,
  overrides: Partial<TranslationPlannerOptions> = {}
): TranslationPlan {
  const options: TranslationPlannerOptions = { ...DEFAULT_TRANSLATION_PLANNER_OPTIONS, ...overrides };
  const drafts: DraftPart[] = [];
  const headingStack: HeadingFrame[] = [];
  let scopeSectionId: string | null = null;
  let scopePath: string[] = [];
  let pendingHeadingText: string | null = null;
  let pendingHardBreak = false;
  let current: DraftPart | null = null;

  const flush = (): void => {
    if (!current || current.sectionIds.length === 0) {
      current = null;
      return;
    }
    drafts.push(current);
    current = null;
  };

  const startDraft = (index: number, key: string): DraftPart => {
    const draft: DraftPart = {
      scopeSectionId,
      headingPath: [...scopePath],
      startSectionId: key,
      endSectionId: key,
      startSectionIndex: index,
      endSectionIndex: index,
      sectionIds: [key],
      texts: [],
      chars: 0,
      hardBreakBefore: pendingHardBreak,
      hasHeadingPrefix: false,
    };
    if (pendingHeadingText) {
      draft.texts.push(pendingHeadingText);
      draft.hasHeadingPrefix = true;
      pendingHeadingText = null;
    }
    pendingHardBreak = false;
    return draft;
  };

  document.sections.forEach((section, index) => {
    const key = sectionKey(section, index);

    if (section.type === "heading") {
      flush();
      const level = Math.min(Math.max(section.level ?? 2, 1), 6);
      while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
        headingStack.pop();
      }
      const text = (section.content ?? "").trim();
      headingStack.push({ level, text });
      scopeSectionId = key;
      scopePath = headingStack.map((frame) => frame.text).filter(Boolean);
      pendingHeadingText = options.translateHeadings && text
        ? `${"#".repeat(level)} ${text}`
        : null;
      pendingHardBreak = true;
      return;
    }

    if (section.type === "code") {
      flush();
      pendingHardBreak = true;
      return;
    }

    const serialized = serializeTranslationSection(section);
    if (!serialized) return;
    const sectionText = sectionLanguageText(section);
    if (!shouldTranslateText(sectionText, targetLang)) {
      flush();
      pendingHardBreak = true;
      return;
    }

    const sectionChars = serialized.length;
    if (current && (
      current.chars + sectionChars > options.partChars ||
      current.sectionIds.length >= options.maxPartSections
    )) {
      flush();
    }

    if (
      !current &&
      sectionChars > options.partChars * options.oversizeSplitFactor &&
      section.type !== "table"
    ) {
      const chunks = splitBySentences(serialized, options.partChars);
      for (const chunk of chunks) {
        const draft = startDraft(index, key);
        draft.texts.push(chunk);
        draft.chars = chunk.length;
        drafts.push(draft);
      }
      return;
    }

    const created = !current;
    if (!current) current = startDraft(index, key);
    current.texts.push(serialized);
    if (!created) current.sectionIds.push(key);
    current.chars += sectionChars;
    current.endSectionId = key;
    current.endSectionIndex = index;

    if (current.chars >= options.partChars || current.sectionIds.length >= options.maxPartSections) {
      flush();
    }
  });
  flush();

  const merged: DraftPart[] = [];
  for (const draft of drafts) {
    const previous = merged[merged.length - 1];
    const mergeable = Boolean(
      previous &&
      draft.chars < options.minPartChars &&
      !draft.hardBreakBefore &&
      !draft.hasHeadingPrefix &&
      previous.scopeSectionId === draft.scopeSectionId &&
      previous.headingPath.join("\u0000") === draft.headingPath.join("\u0000") &&
      previous.endSectionIndex <= draft.startSectionIndex
    );
    if (mergeable && previous) {
      previous.texts.push(...draft.texts);
      previous.sectionIds.push(...draft.sectionIds);
      previous.chars += draft.chars;
      previous.endSectionId = draft.endSectionId;
      previous.endSectionIndex = draft.endSectionIndex;
    } else {
      merged.push(draft);
    }
  }

  const parts = merged.map((draft, index) => makePart(draft, draft.headingPath, index));
  return {
    parts,
    planHash: planHashFor(parts),
    unitCount: parts.length,
    sourceLang: detectDocumentLanguage(document),
  };
}
