import type { TranslationBlock, TranslationContent } from "@uknowledge/knowledge-schema";
import { TranslationContentSchema } from "@uknowledge/knowledge-schema";

export class TranslationParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TranslationParseError";
  }
}

export interface TranslationParseResult {
  content: TranslationContent;
  degraded: boolean;
}

const LIST_LINE_RE = /^(\s*)(?:[-*+]|\d+[.)])\s+(.*)$/u;
const HEADING_LINE_RE = /^(#{1,6})\s+(.*)$/u;
const CAPTION_LINE_RE = /^\[(?:图注|caption|figure|图片)\]\s*(.*)$/iu;
const TABLE_SEPARATOR_RE = /^:?-{3,}:?$/u;
const PROMPT_MARKER_RE = /-{3,}\s*(?:SOURCE|END\s+SOURCE|来源|原文|源文|结束来源|来源结束|原文结束|结束原文)\s*-{3,}/giu;
const HORIZONTAL_RULE_RE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/u;
const PATH_ECHO_RE = /^-{3,}\s*\S[^\n]{0,120}\s>\s\S[^\n]{0,120}$/u;
const METADATA_LINE_RE = /^(?:source\s+language|target\s+language|section\s+path|源语言|来源语言|目标语言|章节路径)\s*[:：]/iu;

/**
 * Removes prompt delimiters and metadata that weaker models sometimes echo
 * into their translation. Blank lines are preserved as paragraph separators.
 */
export function stripPromptEcho(text: string): string {
  const cleaned = text
    .replace(PROMPT_MARKER_RE, "\n")
    .split(/\r?\n/u)
    .map((line) => {
      const trimmed = line.trim();
      if (PATH_ECHO_RE.test(trimmed) || METADATA_LINE_RE.test(trimmed)) return "";
      const withoutDashes = line.replace(/^\s*-{3,}\s*/u, "").trimEnd();
      return HORIZONTAL_RULE_RE.test(withoutDashes) ? "" : withoutDashes;
    })
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n");
  return cleaned.trim();
}

/** Applies prompt-echo cleanup to previously stored model output. */
export function sanitizeTranslationContent(content: TranslationContent): TranslationContent | null {
  const blocks: TranslationBlock[] = [];
  for (const block of content.blocks) {
    switch (block.k) {
      case "h":
      case "p":
      case "bq":
      case "cap": {
        const text = cleanInline(stripPromptEcho(block.t));
        if (text) blocks.push({ ...block, t: text });
        break;
      }
      case "ul": {
        const items: Array<string | { t: string; items?: string[] }> = [];
        for (const item of block.items) {
          if (typeof item === "string") {
            const text = cleanInline(stripPromptEcho(item));
            if (text) items.push(text);
            continue;
          }
          const text = cleanInline(stripPromptEcho(item.t));
          if (!text) continue;
          const children = (item.items ?? [])
            .map((child) => cleanInline(stripPromptEcho(child)))
            .filter(Boolean);
          items.push(children.length > 0 ? { t: text, items: children } : { t: text });
        }
        if (items.length > 0) blocks.push({ k: "ul", items });
        break;
      }
      case "table":
        blocks.push(block);
        break;
    }
  }
  return blocks.length > 0 ? { v: 1, blocks } : null;
}

function cleanInline(text: string): string {
  return text
    .replace(/!\[[^\]]*\]\((?:[^()]|\([^()]*\))*\)/gu, "")
    .replace(/<img\b[^>]*>/giu, "")
    .replace(/<[^>\n]+>/gu, "")
    .replace(/\[图片\]/gu, "")
    .replace(/ /gu, " ")
    .replace(/[ \t]+/gu, " ")
    .trim()
    .slice(0, 20_000);
}

function joinParagraphLines(lines: string[]): string {
  let result = "";
  for (const line of lines) {
    const text = cleanInline(line);
    if (!text) continue;
    if (!result) {
      result = text;
      continue;
    }
    const needsSpace = !/[　-鿿＀-￯]$/u.test(result) &&
      !/^[　-鿿＀-￯]/u.test(text);
    result += needsSpace ? ` ${text}` : text;
  }
  return result;
}

function stripOuterFence(text: string): string {
  const trimmed = text.trim();
  const match = /^```(?:markdown|md|text)?\s*\n([\s\S]*?)\n```$/u.exec(trimmed);
  return match ? match[1].trim() : trimmed;
}

function parseList(items: Array<{ indent: number; text: string }>): TranslationBlock | null {
  if (items.length === 0) return null;
  const top: Array<{ text: string; items?: string[] }> = [];
  for (const item of items) {
    const text = cleanInline(item.text);
    if (!text) continue;
    if (item.indent >= 2 && top.length > 0) {
      const parent = top[top.length - 1];
      parent.items = [...(parent.items ?? []), text];
    } else {
      top.push({ text });
    }
  }
  if (top.length === 0) return null;
  const values = top.map((item) => item.items?.length ? { t: item.text, items: item.items } : item.text);
  return { k: "ul", items: values };
}

function parseTable(lines: string[]): { blocks: TranslationBlock[]; degraded: boolean } {
  const rows: string[][] = [];
  for (const line of lines) {
    const trimmed = line.trim().replace(/^\|/u, "").replace(/\|$/u, "");
    if (!trimmed) continue;
    const cells = trimmed.split("|").map((cell) => cleanInline(cell));
    if (cells.every((cell) => TABLE_SEPARATOR_RE.test(cell))) continue;
    rows.push(cells);
  }
  if (rows.length === 0) return { blocks: [], degraded: false };
  const width = rows[0].length;
  const consistent = rows.every((row) => row.length === width) && width > 0;
  if (!consistent) {
    const blocks: TranslationBlock[] = rows
      .map((row) => cleanInline(row.join(" ")))
      .filter(Boolean)
      .map((text) => ({ k: "p" as const, t: text }));
    return { blocks, degraded: true };
  }
  return { blocks: [{ k: "table", rows }], degraded: false };
}

/**
 * Converts model Markdown into the restricted blocks-v1 format. Anything the
 * format cannot represent is dropped or degraded instead of being rendered as
 * raw HTML.
 */
export function parseTranslationOutput(raw: string): TranslationParseResult {
  const text = stripPromptEcho(stripOuterFence(raw));
  if (!text) throw new TranslationParseError("Empty translation output");

  const blocks: TranslationBlock[] = [];
  let paragraph: string[] = [];
  let quote: string[] = [];
  let listItems: Array<{ indent: number; text: string }> = [];
  let tableLines: string[] = [];
  let degraded = false;
  let inFence = false;

  const flushParagraph = (): void => {
    if (paragraph.length === 0) return;
    const joined = joinParagraphLines(paragraph);
    paragraph = [];
    if (joined) blocks.push({ k: "p", t: joined });
  };
  const flushQuote = (): void => {
    if (quote.length === 0) return;
    const joined = joinParagraphLines(quote);
    quote = [];
    if (joined) blocks.push({ k: "bq", t: joined });
  };
  const flushList = (): void => {
    if (listItems.length === 0) return;
    const block = parseList(listItems);
    listItems = [];
    if (block) blocks.push(block);
  };
  const flushTable = (): void => {
    if (tableLines.length === 0) return;
    const parsed = parseTable(tableLines);
    tableLines = [];
    if (parsed.degraded) degraded = true;
    blocks.push(...parsed.blocks);
  };
  const flushAll = (): void => {
    flushParagraph();
    flushQuote();
    flushList();
    flushTable();
  };

  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trimEnd();
    if (/^\s*```/u.test(line)) {
      flushAll();
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (!line.trim()) {
      flushAll();
      continue;
    }

    const heading = HEADING_LINE_RE.exec(line);
    if (heading) {
      flushAll();
      const content = cleanInline(heading[2]);
      if (content) {
        blocks.push({ k: "h", lvl: Math.min(Math.max(heading[1].length, 1), 6), t: content });
      }
      continue;
    }

    const caption = CAPTION_LINE_RE.exec(line.trim());
    if (caption) {
      flushAll();
      const content = cleanInline(caption[1]);
      if (content) blocks.push({ k: "cap", t: content });
      continue;
    }

    if (/^>\s?/u.test(line)) {
      flushParagraph();
      flushList();
      flushTable();
      quote.push(line.replace(/^>\s?/u, ""));
      continue;
    }

    const list = LIST_LINE_RE.exec(line);
    if (list) {
      flushParagraph();
      flushQuote();
      flushTable();
      listItems.push({ indent: list[1].replace(/\t/gu, "  ").length, text: list[2] });
      continue;
    }

    if (line.trim().startsWith("|") && line.includes("|", line.indexOf("|") + 1)) {
      flushParagraph();
      flushQuote();
      flushList();
      tableLines.push(line);
      continue;
    }

    flushQuote();
    flushList();
    flushTable();
    paragraph.push(line);
  }
  flushAll();

  if (blocks.length === 0) {
    throw new TranslationParseError("Translation output contained no translatable blocks");
  }

  const content = TranslationContentSchema.parse({ v: 1, blocks });
  return { content, degraded };
}
