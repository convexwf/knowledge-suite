import type { DocumentSection } from "@uknowledge/knowledge-schema";

const MARKDOWN_IMAGE_RE = /!\[[^\]]*\]\((?:[^()]|\([^()]*\))*\)/gu;
const HTML_IMAGE_RE = /<img\b[^>]*>/giu;

/** Images stay in the source document; translation only carries text. */
export function replaceInlineImages(text: string): string {
  return text
    .replace(MARKDOWN_IMAGE_RE, "[图片]")
    .replace(HTML_IMAGE_RE, "[图片]");
}

function cellText(value: unknown): string {
  if (value == null) return "";
  const text = typeof value === "string" ? value : String(value);
  return replaceInlineImages(text)
    .replace(/\r?\n/gu, " ")
    .replace(/\|/gu, "\\|")
    .trim();
}

function serializeList(section: DocumentSection): string {
  const lines: string[] = [];
  for (const item of section.items ?? []) {
    if (typeof item === "string") {
      lines.push(`- ${replaceInlineImages(item).trim()}`);
      continue;
    }
    lines.push(`- ${replaceInlineImages(item.text).trim()}`);
    for (const child of item.items ?? []) {
      lines.push(`  - ${replaceInlineImages(child).trim()}`);
    }
  }
  return lines.join("\n");
}

function serializeTable(section: DocumentSection): string {
  const rows = (section.rows ?? []) as unknown[][];
  if (rows.length === 0) return "";
  const width = Math.max(...rows.map((row) => Array.isArray(row) ? row.length : 0));
  if (width === 0) return "";
  const lines: string[] = [];
  rows.forEach((row, index) => {
    const cells = Array.isArray(row) ? row.map(cellText) : [cellText(row)];
    while (cells.length < width) cells.push("");
    lines.push(`| ${cells.join(" | ")} |`);
    if (index === 0) {
      lines.push(`| ${Array.from({ length: width }, () => "---").join(" | ")} |`);
    }
  });
  return lines.join("\n");
}

function serializeFigure(section: DocumentSection): string {
  const lines: string[] = [];
  for (const asset of section.assets ?? []) {
    const caption = replaceInlineImages(asset.caption ?? "").trim();
    const alt = replaceInlineImages(asset.alt ?? "").trim();
    if (caption) lines.push(`[图注] ${caption}`);
    else if (alt) lines.push(`[图注] ${alt}`);
  }
  return lines.join("\n");
}

/**
 * Serializes a section into the source text sent to the model. Returns null
 * when the section carries no translatable text (for example an image-only
 * figure). Code sections are never serialized for translation.
 */
export function serializeTranslationSection(section: DocumentSection): string | null {
  switch (section.type) {
    case "heading": {
      const text = replaceInlineImages(section.content ?? "").trim();
      return text ? `${"#".repeat(Math.min(Math.max(section.level ?? 2, 1), 6))} ${text}` : null;
    }
    case "paragraph":
    case "blockquote": {
      const text = replaceInlineImages(section.content ?? "").trim();
      if (!text) return null;
      return section.type === "blockquote" ? `> ${text}` : text;
    }
    case "list": {
      const text = serializeList(section).trim();
      return text || null;
    }
    case "table": {
      const text = serializeTable(section).trim();
      return text || null;
    }
    case "figure": {
      const text = serializeFigure(section).trim();
      return text || null;
    }
    case "code":
    default:
      return null;
  }
}

/** Source text with image placeholders removed, used by validation. */
export function sourceTextForValidation(text: string): string {
  return text.replace(/\[图片\]/gu, " ");
}
