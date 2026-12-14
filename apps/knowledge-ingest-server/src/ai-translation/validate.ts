import type { TranslationContent } from "@uknowledge/knowledge-schema";
import { targetPrimaryLanguage } from "./language.js";

export type TranslationValidationCode =
  | "empty"
  | "truncated"
  | "too_short"
  | "too_long"
  | "wrong_language"
  | "missing_placeholders"
  | "unchanged";

export class TranslationValidationError extends Error {
  constructor(
    readonly code: TranslationValidationCode,
    message: string
  ) {
    super(message);
    this.name = "TranslationValidationError";
  }
}

const CODE_SPAN_RE = /`[^`\n]+`/gu;
const FORMULA_RE = /\$\$[\s\S]*?\$\$|\$[^$\n]+\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]/gu;
const URL_RE = /https?:\/\/[^\s<>"')\]]+/gu;

export function flattenTranslationContent(content: TranslationContent): string {
  const parts: string[] = [];
  for (const block of content.blocks) {
    switch (block.k) {
      case "h":
      case "p":
      case "bq":
      case "cap":
        parts.push(block.t);
        break;
      case "ul":
        for (const item of block.items) {
          if (typeof item === "string") parts.push(item);
          else parts.push(item.t, ...(item.items ?? []));
        }
        break;
      case "table":
        for (const row of block.rows) parts.push(row.join(" "));
        break;
    }
  }
  return parts.join("\n");
}

function stripProtected(text: string): string {
  return text
    .replace(CODE_SPAN_RE, " ")
    .replace(FORMULA_RE, " ")
    .replace(URL_RE, " ");
}

function nonWhitespaceLength(text: string): number {
  return text.replace(/\s+/gu, "").length;
}

function countHan(text: string): number {
  return (text.match(/[㐀-鿿]/gu) ?? []).length;
}

function countLatin(text: string): number {
  return (text.match(/[A-Za-z]/gu) ?? []).length;
}

function protectedTokens(text: string): string[] {
  const tokens: string[] = [];
  for (const pattern of [CODE_SPAN_RE, FORMULA_RE, URL_RE]) {
    const matches = text.match(pattern) ?? [];
    tokens.push(...matches.map((token) => token.trim()));
  }
  return tokens.sort();
}

function comparable(text: string): string {
  return text
    .toLowerCase()
    .replace(/\s+/gu, "")
    .replace(/[\p{P}\p{S}]/gu, "");
}

export interface TranslationValidationInput {
  sourceText: string;
  content: TranslationContent;
  targetLang: string;
  finishReason?: string;
}

export function validateTranslation(input: TranslationValidationInput): void {
  const translated = flattenTranslationContent(input.content).trim();
  if (!translated) {
    throw new TranslationValidationError("empty", "Translation is empty");
  }
  if (input.finishReason === "length" || input.finishReason === "max_tokens") {
    throw new TranslationValidationError(
      "truncated",
      "Translation was truncated because the model hit its token limit"
    );
  }

  const sourceCore = stripProtected(input.sourceText);
  const translatedCore = stripProtected(translated);
  const sourceLength = nonWhitespaceLength(sourceCore);
  const translatedLength = nonWhitespaceLength(translatedCore);
  if (sourceLength > 0) {
    const ratio = translatedLength / sourceLength;
    const target = targetPrimaryLanguage(input.targetLang);
    const [min, max] = target === "zh" ? [0.12, 0.9] : [0.45, 1.8];
    if (ratio < min) {
      throw new TranslationValidationError(
        "too_short",
        `Translation is too short (length ratio ${ratio.toFixed(2)} < ${min})`
      );
    }
    if (ratio > max) {
      throw new TranslationValidationError(
        "too_long",
        `Translation is too long (length ratio ${ratio.toFixed(2)} > ${max})`
      );
    }
  }

  if (targetPrimaryLanguage(input.targetLang) === "zh") {
    const han = countHan(translatedCore);
    const latin = countLatin(translatedCore);
    const total = han + latin;
    if (total > 0 && han / total < 0.35) {
      throw new TranslationValidationError(
        "wrong_language",
        `Translation does not look like Chinese (CJK ratio ${(han / total).toFixed(2)} < 0.35)`
      );
    }
  }

  const expected = protectedTokens(input.sourceText);
  const actual = protectedTokens(translated);
  if (expected.length !== actual.length || expected.some((token, index) => token !== actual[index])) {
    throw new TranslationValidationError(
      "missing_placeholders",
      "Translation changed or dropped code spans, formulas, or URLs"
    );
  }

  if (comparable(translated) === comparable(input.sourceText)) {
    throw new TranslationValidationError("unchanged", "Translation is identical to the source text");
  }
}
