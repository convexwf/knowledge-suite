import type { TranslationBundlePart } from "./types.js";

export interface TranslationDisplayGroup {
  key: string;
  parts: TranslationBundlePart[];
  anchorSectionId: string;
  anchorSectionIndex: number;
  sourceChars: number;
}

export interface TranslationLayoutOptions {
  targetChars?: number;
  maxSections?: number;
}

const DEFAULT_TARGET_CHARS = 2_200;
const DEFAULT_MAX_SECTIONS = 8;

export function isVisibleTranslationPart(part: TranslationBundlePart): boolean {
  return (part.status === "done" || part.status === "stale") && part.content != null && part.sectionIds.length > 0;
}

/**
 * Groups adjacent single-section translation units so short source sections do
 * not each get their own translation block. Multi-section units stay atomic.
 */
export function groupTranslationParts(
  parts: TranslationBundlePart[],
  options: TranslationLayoutOptions = {}
): TranslationDisplayGroup[] {
  const targetChars = Math.max(options.targetChars ?? DEFAULT_TARGET_CHARS, 200);
  const maxSections = Math.max(options.maxSections ?? DEFAULT_MAX_SECTIONS, 1);
  const candidates = parts
    .filter(isVisibleTranslationPart)
    .sort((a, b) => a.startSectionIndex - b.startSectionIndex || a.partIndex - b.partIndex);

  const groups: TranslationDisplayGroup[] = [];
  const startGroup = (part: TranslationBundlePart): TranslationDisplayGroup => ({
    key: `tg-${part.partId}`,
    parts: [part],
    anchorSectionId: part.endSectionId,
    anchorSectionIndex: part.endSectionIndex,
    sourceChars: part.sourceChars,
  });
  let current: TranslationDisplayGroup | null = null;

  for (const part of candidates) {
    const atomic = part.sectionIds.length > 1;
    const sectionCount = part.sectionIds.length;
    const currentParts = current?.parts ?? [];
    const previous = currentParts[currentParts.length - 1];
    const contiguous = !previous || previous.endSectionIndex + 1 === part.startSectionIndex;
    const scopeChanged = previous != null && previous.scopeSectionId !== part.scopeSectionId;
    const wouldOverflow = current != null &&
      current.sourceChars + part.sourceChars > targetChars &&
      currentParts.length > 0;
    const tooManySections = current != null &&
      currentParts.reduce((count, entry) => count + entry.sectionIds.length, 0) + sectionCount > maxSections;

    if (current && (atomic || scopeChanged || !contiguous || wouldOverflow || tooManySections)) {
      groups.push(current);
      current = null;
    }
    if (atomic) {
      groups.push(startGroup(part));
      continue;
    }
    if (!current) {
      current = startGroup(part);
    } else {
      current.parts.push(part);
      current.key = `tg-${current.parts[0].partId}-${part.partId}`;
      current.anchorSectionId = part.endSectionId;
      current.anchorSectionIndex = part.endSectionIndex;
      current.sourceChars += part.sourceChars;
    }
    const sections = current.parts.reduce((count, entry) => count + entry.sectionIds.length, 0);
    if (current.sourceChars >= targetChars || sections >= maxSections) {
      groups.push(current);
      current = null;
    }
  }
  if (current) groups.push(current);

  return groups;
}
