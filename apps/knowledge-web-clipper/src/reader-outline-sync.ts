export function collectSectionIds(root: ParentNode): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const element of Array.from(root.querySelectorAll<HTMLElement>("[data-section-id]"))) {
    const id = element.dataset.sectionId;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/**
 * Maps an arbitrary section (a paragraph, list item, ...) to the nearest
 * preceding outline target (a heading) so the outline can highlight the
 * section the reader is currently inside.
 */
export function nearestOutlineTarget(
  sectionIds: readonly string[],
  outlineTargets: ReadonlySet<string>,
  sectionId: string | null | undefined
): string | null {
  if (!sectionId || outlineTargets.size === 0) return null;
  const start = sectionIds.indexOf(sectionId);
  if (start === -1) return null;
  for (let index = start; index >= 0; index -= 1) {
    const candidate = sectionIds[index];
    if (outlineTargets.has(candidate)) return candidate;
  }
  return null;
}
