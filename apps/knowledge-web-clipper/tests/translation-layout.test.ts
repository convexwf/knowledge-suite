import { describe, expect, it } from "vitest";
import { groupTranslationParts } from "../src/translation-layout.js";
import type { TranslationBundlePart } from "../src/types.js";

function part(index: number, sourceChars: number, sectionIds = [`s-${index}`]): TranslationBundlePart {
  return {
    partId: `tp-${index}`,
    partIndex: index,
    scopeSectionId: null,
    startSectionId: sectionIds[0],
    endSectionId: sectionIds[sectionIds.length - 1],
    startSectionIndex: index,
    endSectionIndex: index + sectionIds.length - 1,
    sectionIds,
    sourceHash: `hash-${index}`,
    sourceChars,
    status: "done",
    origin: "human",
    content: { v: 1, blocks: [{ k: "p", t: `译文 ${index}` }] },
    error: null,
    updatedAt: "2026-12-13T00:00:00.000Z"
  };
}

describe("groupTranslationParts", () => {
  it("merges short adjacent sections up to the character budget", () => {
    const groups = groupTranslationParts([
      part(0, 900),
      part(1, 900),
      part(2, 900)
    ], { targetChars: 2_200, maxSections: 8 });

    expect(groups).toHaveLength(2);
    expect(groups[0].parts.map((entry) => entry.partId)).toEqual(["tp-0", "tp-1"]);
    expect(groups[0].anchorSectionId).toBe("s-1");
    expect(groups[1].parts.map((entry) => entry.partId)).toEqual(["tp-2"]);
  });

  it("keeps long sections alone and flushes at gaps", () => {
    const groups = groupTranslationParts([
      part(0, 2_500),
      part(1, 200),
      part(3, 200)
    ], { targetChars: 2_200, maxSections: 8 });

    expect(groups.map((group) => group.parts.map((entry) => entry.partId))).toEqual([
      ["tp-0"],
      ["tp-1"],
      ["tp-3"]
    ]);
  });

  it("renders multi-section units atomically", () => {
    const groups = groupTranslationParts([
      part(0, 200),
      part(1, 400, ["s-1", "s-2"]),
      part(3, 200)
    ], { targetChars: 2_200, maxSections: 8 });

    expect(groups.map((group) => group.parts.map((entry) => entry.partId))).toEqual([
      ["tp-0"],
      ["tp-1"],
      ["tp-3"]
    ]);
    expect(groups[1].anchorSectionId).toBe("s-2");
  });

  it("starts a new group at each heading scope", () => {
    const intro = part(0, 100);
    const heading = { ...part(1, 20), scopeSectionId: "s-1" };
    const paragraph = { ...part(2, 300), scopeSectionId: "s-1" };
    const nextHeading = { ...part(3, 20), scopeSectionId: "s-3" };
    const nextParagraph = { ...part(4, 300), scopeSectionId: "s-3" };
    const groups = groupTranslationParts(
      [intro, heading, paragraph, nextHeading, nextParagraph],
      { targetChars: 2_200, maxSections: 8 }
    );

    expect(groups.map((group) => group.parts.map((entry) => entry.partId))).toEqual([
      ["tp-0"],
      ["tp-1", "tp-2"],
      ["tp-3", "tp-4"]
    ]);
  });

  it("skips failed parts and enforces max sections", () => {
    const failed = { ...part(0, 100), status: "failed" as const, content: null };
    const groups = groupTranslationParts([
      failed,
      part(1, 100),
      part(2, 100),
      part(3, 100)
    ], { targetChars: 10_000, maxSections: 2 });

    expect(groups.map((group) => group.parts.map((entry) => entry.partId))).toEqual([
      ["tp-1", "tp-2"],
      ["tp-3"]
    ]);
  });
});
