import { describe, expect, it } from "vitest";
import type { KnowledgeDocument, DocumentSection } from "@uknowledge/knowledge-schema";
import { planTranslation } from "./planner.js";

function documentWith(sections: DocumentSection[]): KnowledgeDocument {
  return {
    doc_id: "doc-1",
    meta: {
      title: "Test document",
      source: { type: "markdown" },
      ingested_at: "2026-01-01T00:00:00.000Z",
      language: "en"
    },
    sections
  };
}

function paragraph(id: string, text: string): DocumentSection {
  return { section_id: id, type: "paragraph", content: text };
}

function heading(id: string, text: string, level = 2): DocumentSection {
  return { section_id: id, type: "heading", level, content: text };
}

describe("planTranslation", () => {
  it("scopes parts by heading, keeps the intro anchor, and translates headings into the first part", () => {
    const document = documentWith([
      paragraph("intro-p", "An introduction paragraph that should become its own scope."),
      heading("h-intro", "Introduction"),
      paragraph("p-1", "First body paragraph. ".repeat(20)),
      paragraph("p-2", "Second body paragraph. ".repeat(20)),
      heading("h-next", "Implementation"),
      paragraph("p-3", "Implementation body. ".repeat(30))
    ]);

    const plan = planTranslation(document, "zh-cn", {
      partChars: 2_200,
      maxPartSections: 8,
      minPartChars: 300,
      oversizeSplitFactor: 1.8,
      translateHeadings: true
    });

    expect(plan.parts).toHaveLength(3);
    expect(plan.parts[0]).toMatchObject({
      scopeSectionId: null,
      startSectionId: "intro-p",
      endSectionId: "intro-p",
      partIndex: 0
    });
    expect(plan.parts[1]).toMatchObject({
      scopeSectionId: "h-intro",
      startSectionId: "p-1",
      endSectionId: "p-2"
    });
    expect(plan.parts[1].sourceText.startsWith("## Introduction")).toBe(true);
    expect(plan.parts[2]).toMatchObject({
      scopeSectionId: "h-next",
      startSectionId: "p-3",
      endSectionId: "p-3"
    });
    expect(plan.parts[2].sourceText.startsWith("## Implementation")).toBe(true);
    expect(plan.planHash).toMatch(/^[a-f0-9]{64}$/);
    expect(plan.unitCount).toBe(3);
  });

  it("splits oversized sections at sentence boundaries while sharing one anchor", () => {
    const sentence = "This sentence is long enough to matter for splitting. ";
    const oversized = sentence.repeat(120);
    const document = documentWith([
      heading("h-1", "Long section"),
      paragraph("p-long", oversized),
      paragraph("p-tail", "Tail paragraph.")
    ]);

    const plan = planTranslation(document, "zh-cn", {
      partChars: 500,
      maxPartSections: 8,
      minPartChars: 10,
      oversizeSplitFactor: 1.2,
      translateHeadings: true
    });

    expect(plan.parts.length).toBeGreaterThan(2);
    const longParts = plan.parts.filter((part) => part.sectionIds.includes("p-long"));
    expect(longParts.length).toBeGreaterThan(1);
    for (const part of longParts) {
      expect(part.startSectionId).toBe("p-long");
      expect(part.endSectionId).toBe("p-long");
    }
    expect(longParts[0].sourceText.startsWith("## Long section")).toBe(true);
    expect(longParts.slice(1).every((part) => !part.sourceText.startsWith("## Long section"))).toBe(true);
  });

  it("breaks before code blocks and never includes code text", () => {
    const document = documentWith([
      heading("h-1", "Code"),
      paragraph("p-before", "Text before the code block. ".repeat(10)),
      { section_id: "c-1", type: "code", language: "ts", content: "const secret = 'do not translate';" },
      paragraph("p-after", "Text after the code block. ".repeat(10))
    ]);

    const plan = planTranslation(document, "zh-cn", { minPartChars: 300 });

    expect(plan.parts).toHaveLength(2);
    expect(plan.parts[0].sectionIds).toEqual(["p-before"]);
    expect(plan.parts[1].sectionIds).toEqual(["p-after"]);
    expect(plan.parts[1].hardBreakBefore).toBe(true);
    expect(plan.parts[0].sourceText).not.toContain("do not translate");
    expect(plan.parts[1].sourceText).not.toContain("do not translate");
  });

  it("skips sections already written in the target language", () => {
    const document = documentWith([
      heading("h-1", "Mixed language"),
      paragraph("p-en", "This English paragraph needs a translation. ".repeat(10)),
      paragraph("p-zh", "这一段已经是中文，不需要再次翻译。".repeat(5))
    ]);

    const plan = planTranslation(document, "zh-cn", { minPartChars: 10 });

    expect(plan.parts).toHaveLength(1);
    expect(plan.parts[0].sectionIds).toEqual(["p-en"]);
  });

  it("produces no parts for code-only documents", () => {
    const document = documentWith([
      heading("h-1", "Only code"),
      { section_id: "c-1", type: "code", content: "console.log('hello');" }
    ]);

    expect(planTranslation(document, "zh-cn").parts).toHaveLength(0);
  });

  it("is stable for identical documents and changes when source text changes", () => {
    const sections = [
      heading("h-1", "Stable"),
      paragraph("p-1", "A paragraph that stays the same. ".repeat(10))
    ];
    const first = planTranslation(documentWith(sections), "zh-cn");
    const second = planTranslation(documentWith(sections.map((section) => ({ ...section }))), "zh-cn");
    const changed = planTranslation(documentWith([
      sections[0],
      paragraph("p-1", "A paragraph that changed. ".repeat(10))
    ]), "zh-cn");

    expect(first.planHash).toBe(second.planHash);
    expect(first.parts[0].sourceHash).toBe(second.parts[0].sourceHash);
    expect(changed.planHash).not.toBe(first.planHash);
  });
});
