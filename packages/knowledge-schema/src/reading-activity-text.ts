export const readingSectionTypes = ["paragraph", "blockquote", "list", "table"] as const;
export type ReadingSectionType = typeof readingSectionTypes[number];

interface ReadingSection {
  type: string;
  content?: string;
  items?: Array<string | { text: string; items?: string[] }>;
  rows?: unknown[];
}

export function isReadingSectionType(type: string): type is ReadingSectionType {
  return readingSectionTypes.some((eligible) => eligible === type);
}

export function readingCharCount(section: ReadingSection): number {
  if (!isReadingSectionType(section.type)) return 0;
  const rows = section.rows?.filter(Array.isArray) ?? [];
  const fields = section.type === "list"
    ? (section.items ?? []).flatMap((item) => typeof item === "string" ? [item] : [item.text, ...(item.items ?? [])])
    : section.type === "table" && rows.length
      ? rows.flatMap((row) => row.map((cell) => String(cell ?? "")))
      : [section.content ?? ""];
  return fields.reduce((sum, field) => sum + countInline(field), 0);
}

function countInline(value: string): number {
  // Match Reader inline tokens before stripping formula text, so e.g. dollar
  // signs inside inline code are treated as literal characters.
  const tokens = /`([^`]+)`|\[([^\]]+)]\(([^)]+)\)|\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\\\((.+?)\\\)|(?<!\$)\$([^$\n]+?)\$(?!\$)/g;
  let text = "";
  let cursor = 0;
  for (const match of value.matchAll(tokens)) {
    text += value.slice(cursor, match.index) + (match[1] ?? match[2] ?? "");
    cursor = match.index! + match[0].length;
  }
  text += value.slice(cursor);
  return [...text.normalize("NFC").matchAll(/[\p{L}\p{Nd}]/gu)].length;
}
