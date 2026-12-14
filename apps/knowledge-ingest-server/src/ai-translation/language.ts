import type { DocumentSection, KnowledgeDocument } from "@uknowledge/knowledge-schema";

const KANA_RE = /[぀-ヿ]/gu;
const HAN_RE = /[㐀-鿿]/gu;
const LATIN_RE = /[A-Za-z]/gu;

export function primaryLanguage(input: string | null | undefined): string | null {
  const value = (input ?? "").trim().toLowerCase();
  if (!value) return null;
  const primary = value.split(/[-_]/)[0];
  return primary || null;
}

export function targetPrimaryLanguage(targetLang: string): string {
  return primaryLanguage(targetLang) ?? "zh";
}

function countMatches(text: string, pattern: RegExp): number {
  const matches = text.match(pattern);
  return matches ? matches.length : 0;
}

export function detectTextLanguage(text: string): string | null {
  const visible = text.replace(/\s+/gu, "");
  if (!visible) return null;
  const kana = countMatches(visible, KANA_RE);
  const han = countMatches(visible, HAN_RE);
  const latin = countMatches(visible, LATIN_RE);
  const total = kana + han + latin;
  if (total === 0) return null;
  if (kana > 0 && kana / total >= 0.1) return "ja";
  if (han / total >= 0.5) return "zh";
  if (latin / total >= 0.5) return "en";
  return null;
}

export function detectDocumentLanguage(document: KnowledgeDocument): string | null {
  const metaLanguage = primaryLanguage(document.meta.language);
  if (metaLanguage) return metaLanguage;
  const sample = document.sections
    .filter((section) => section.type === "paragraph" || section.type === "blockquote")
    .slice(0, 12)
    .map((section) => section.content ?? "")
    .join("\n")
    .slice(0, 8_000);
  return detectTextLanguage(sample);
}

export function isAlreadyTargetLanguage(
  document: KnowledgeDocument,
  targetLang: string
): boolean {
  const source = detectDocumentLanguage(document);
  if (!source) return false;
  return source === targetPrimaryLanguage(targetLang);
}

export function sectionLanguageText(section: DocumentSection): string {
  if (section.type === "list") {
    return (section.items ?? [])
      .map((item) => typeof item === "string" ? item : [item.text, ...(item.items ?? [])].join(" "))
      .join("\n");
  }
  if (section.type === "table") {
    return (section.rows ?? [])
      .map((row) => Array.isArray(row) ? row.map((cell) => String(cell)).join(" ") : String(row))
      .join("\n");
  }
  if (section.type === "figure") {
    return (section.assets ?? [])
      .map((asset) => [asset.caption, asset.alt].filter(Boolean).join(" "))
      .join("\n");
  }
  return section.content ?? "";
}

/**
 * Mixed-language documents are translated section by section. A section already
 * written in the target language is left alone. Japanese contains Han
 * characters, so kana must be checked before the Han ratio.
 */
export function shouldTranslateSection(section: DocumentSection, targetLang: string): boolean {
  if (section.type === "code" || section.type === "heading") return false;
  if (section.type === "figure") {
    return (section.assets ?? []).some((asset) => Boolean(asset.caption?.trim() || asset.alt?.trim()));
  }
  const text = sectionLanguageText(section);
  if (!text.trim()) return false;
  return shouldTranslateText(text, targetLang);
}

export function shouldTranslateText(text: string, targetLang: string): boolean {
  const visible = text.replace(/\s+/gu, "");
  if (!visible) return false;
  const kana = countMatches(visible, KANA_RE);
  const han = countMatches(visible, HAN_RE);
  const latin = countMatches(visible, LATIN_RE);
  const total = kana + han + latin;
  if (total === 0) return true;
  const target = targetPrimaryLanguage(targetLang);

  if (target === "zh") {
    if (kana / total >= 0.05) return true;
    return han / total < 0.5;
  }
  if (target === "ja") {
    if (kana / total >= 0.1) return false;
    return han / total < 0.5;
  }
  if (target === "en") {
    if (kana > 0 || han / total >= 0.2) return true;
    return latin / total < 0.85;
  }
  return true;
}
