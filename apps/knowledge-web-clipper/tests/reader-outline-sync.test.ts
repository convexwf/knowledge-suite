import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import { collectSectionIds, nearestOutlineTarget } from "../src/reader-outline-sync.js";

describe("reader outline sync helpers", () => {
  it("collects section IDs in body order and drops duplicates", () => {
    const { document } = parseHTML("<!doctype html><html><body><main></main></body></html>");
    const root = document.querySelector("main") as HTMLElement;
    root.innerHTML = `
      <h1 data-section-id="heading-1">Intro</h1>
      <p data-section-id="paragraph-1">text</p>
      <p data-section-id="paragraph-1">duplicate wrapper</p>
      <h2 data-section-id="heading-2">Details</h2>
    `;

    expect(collectSectionIds(root)).toEqual(["heading-1", "paragraph-1", "heading-2"]);
  });

  it("maps a section to the nearest preceding outline heading", () => {
    const sectionIds = ["heading-1", "paragraph-1", "heading-2", "paragraph-2", "paragraph-3"];
    const targets = new Set(["heading-1", "heading-2"]);

    expect(nearestOutlineTarget(sectionIds, targets, "heading-2")).toBe("heading-2");
    expect(nearestOutlineTarget(sectionIds, targets, "paragraph-3")).toBe("heading-2");
    expect(nearestOutlineTarget(sectionIds, targets, "paragraph-1")).toBe("heading-1");
  });

  it("returns null when there is no outline target at or before the section", () => {
    const sectionIds = ["paragraph-1", "heading-1"];
    const targets = new Set(["heading-1"]);

    expect(nearestOutlineTarget(sectionIds, targets, "paragraph-1")).toBeNull();
    expect(nearestOutlineTarget(sectionIds, targets, "missing")).toBeNull();
    expect(nearestOutlineTarget(sectionIds, targets, null)).toBeNull();
    expect(nearestOutlineTarget(sectionIds, new Set(), "heading-1")).toBeNull();
  });
});
