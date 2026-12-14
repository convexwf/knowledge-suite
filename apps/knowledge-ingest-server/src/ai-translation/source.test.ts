import { describe, expect, it } from "vitest";
import type { DocumentSection, KnowledgeDocument } from "@uknowledge/knowledge-schema";
import { buildTranslationSource } from "./source.js";

function documentWith(sections: DocumentSection[]): KnowledgeDocument {
  return {
    doc_id: "doc-1",
    meta: {
      title: "Test document",
      source: { type: "markdown" },
      ingested_at: "2026-01-01T00:00:00.000Z",
      language: "en",
    },
    sections,
  };
}

const document = documentWith([
  { section_id: "h-1", type: "heading", level: 2, content: "Introduction" },
  { section_id: "p-1", type: "paragraph", content: "First paragraph. ".repeat(60) },
  { section_id: "code-1", type: "code", language: "ts", content: "const secret = 1;" },
  { section_id: "h-2", type: "heading", level: 2, content: "Methods" },
  { section_id: "p-2", type: "paragraph", content: "Second paragraph. ".repeat(60) },
  { section_id: "zh-1", type: "paragraph", content: "这一段已经是中文，不需要翻译。" },
]);

describe("buildTranslationSource", () => {
  it("returns compact section-addressed Markdown and skips code and target-language text", () => {
    const source = buildTranslationSource(document, "item-1", { targetLang: "zh-CN" });

    expect(source.complete).toBe(true);
    expect(source.nextCursor).toBeNull();
    expect(source.sections.map((section) => section.sectionId)).toEqual([
      "h-1",
      "p-1",
      "h-2",
      "p-2",
    ]);
    expect(source.sections[0]).toMatchObject({
      type: "heading",
      level: 2,
      headingPath: ["Introduction"],
      markdown: "## Introduction",
    });
    expect(source.sections[1].headingPath).toEqual(["Introduction"]);
    expect(source.sections[2].headingPath).toEqual(["Methods"]);
    expect(JSON.stringify(source)).not.toContain("const secret");
    expect(source.totalSections).toBe(4);
    expect(source.totalChars).toBeGreaterThan(0);
  });

  it("chunks at section boundaries and returns context for the next call", () => {
    const first = buildTranslationSource(document, null, { targetLang: "zh-CN", maxChars: 500 });
    expect(first.complete).toBe(false);
    expect(first.nextCursor).not.toBeNull();
    expect(first.sections.length).toBeGreaterThan(0);

    const second = buildTranslationSource(document, null, {
      targetLang: "zh-CN",
      maxChars: 500,
      cursor: Number(first.nextCursor),
      contextChars: 200,
    });
    expect(second.sections[0].sectionId).not.toBe(first.sections[0].sectionId);
    expect(second.contextBefore.length).toBeGreaterThan(0);
    expect(second.totalSections).toBe(4);
  });

  it("returns an oversized section whole instead of truncating it", () => {
    const source = buildTranslationSource(documentWith([
      { section_id: "p-long", type: "paragraph", content: "Long text. ".repeat(200) },
    ]), null, { targetLang: "zh-CN", maxChars: 1_000 });

    expect(source.sections).toHaveLength(1);
    expect(source.sections[0].sectionId).toBe("p-long");
    expect(source.sections[0].sourceChars).toBeGreaterThan(1_000);
    expect(source.complete).toBe(true);
  });

  it("filters requested section IDs and reports unknown or untranslatable sections", () => {
    const source = buildTranslationSource(document, null, {
      targetLang: "zh-CN",
      sectionIds: ["p-1"],
    });
    expect(source.sections.map((section) => section.sectionId)).toEqual(["p-1"]);
    expect(source.complete).toBe(true);

    expect(() => buildTranslationSource(document, null, {
      targetLang: "zh-CN",
      sectionIds: ["missing"],
    })).toThrow(/not found/u);

    expect(() => buildTranslationSource(document, null, {
      targetLang: "zh-CN",
      sectionIds: ["code-1"],
    })).toThrow(/no translatable text/u);
  });
});
