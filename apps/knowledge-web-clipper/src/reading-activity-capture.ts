import type { ReadingActivityEvent, ReadingSectionType } from "@uknowledge/knowledge-schema";
import { isReadingSectionType, readingCharCount } from "./reading-activity-text.js";
import type { KnowledgeDocument } from "./types.js";

const SAMPLE_MS = 250;
const DWELL_MS = 2000;
const REARM_MS = 5000;
const IDLE_MS = 40_000;
const SPAN_MS = 15_000;
const JUMP_SETTLE_MS = 400;
const VISIBLE_SHARE = 0.7;
const LONG_BLOCK_SHARE = 0.8;

type Subject = Pick<ReadingActivityEvent, "category" | "itemId" | "docId">;
type Section = KnowledgeDocument["sections"][number];
type Rect = Pick<DOMRectReadOnly, "left" | "top" | "right" | "bottom">;
type Region = { rect: Rect; clip?: Rect };

interface Block {
  sectionIndex: number;
  sectionType: ReadingSectionType;
  sectionId: string | null;
  charCount: number;
  nodes: HTMLElement[];
  pending: Map<string, number>;
  covered: Set<string>;
  coveredArea: number;
  layout: string;
  locked: boolean;
  absentSince?: number;
}

export class ReadingActivityCapture {
  private readonly nodes = new Map<HTMLElement, Block>();
  private readonly blocks = new Map<number, Block>();
  private readonly nearby = new Map<Block, Set<HTMLElement>>();
  private readonly unfinished = new Set<Block>();
  private readonly locked = new Set<Block>();
  private readonly observer: IntersectionObserver;
  private readonly listeners = new AbortController();
  private readonly timer: number;
  private readonly overlays: HTMLElement[];
  private lastInputAt = -Infinity;
  private inactiveSince?: number;
  private suppressUntil = 0;
  private lastSample?: number;
  private span?: { startAt: number; endAt: number; lastSample: number };
  private ready = false;

  constructor(
    readonly subject: Subject,
    private readonly root: HTMLElement,
    private readonly record: (event: ReadingActivityEvent) => void
  ) {
    this.overlays = Array.from(document.querySelectorAll<HTMLElement>(".reader-header, .outline-panel, .annotation-panel, .reader-action-group, .back-to-top"));
    this.observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const node = entry.target as HTMLElement;
        const block = this.nodes.get(node);
        if (!block) continue;
        const nodes = this.nearby.get(block) ?? new Set<HTMLElement>();
        if (entry.isIntersecting) nodes.add(node);
        else nodes.delete(node);
        if (nodes.size) this.nearby.set(block, nodes);
        else {
          this.nearby.delete(block);
          block.pending.clear();
        }
      }
    });
    const options = { passive: true, capture: true, signal: this.listeners.signal };
    for (const type of ["wheel", "pointerdown", "keydown", "touchstart", "click"] as const) {
      window.addEventListener(type, (event) => {
        if (event.isTrusted) this.lastInputAt = performance.now();
      }, options);
    }
    window.addEventListener("scroll", () => {
      const now = performance.now();
      if (now < this.suppressUntil) this.suppressUntil = now + JUMP_SETTLE_MS;
    }, options);
    window.addEventListener("blur", () => this.deactivate(performance.now()), options);
    window.addEventListener("focus", () => {
      this.lastInputAt = performance.now();
    }, options);
    window.addEventListener("pagehide", () => this.deactivate(performance.now()), options);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) this.deactivate(performance.now());
    }, options);
    this.timer = window.setInterval(() => this.sample(), SAMPLE_MS);
    this.lastInputAt = performance.now();
  }

  register(section: Section, index: number, nodes: HTMLElement[]): void {
    if (!nodes.length || !isReadingSectionType(section.type)) return;
    const charCount = readingCharCount(section);
    if (!charCount) return;
    const previous = this.blocks.get(index);
    const block: Block = {
      sectionIndex: index, sectionType: section.type, sectionId: section.section_id ?? null,
      charCount, nodes, pending: new Map(), covered: new Set(), coveredArea: 0, layout: "",
      locked: previous?.locked ?? false, absentSince: previous?.absentSince
    };
    this.blocks.set(index, block);
    if (previous) this.locked.delete(previous);
    if (block.locked) this.locked.add(block);
    for (const node of nodes) {
      this.nodes.set(node, block);
      this.observer.observe(node);
    }
  }

  start(): void {
    this.ready = true;
    this.suppressForJump();
  }

  rebind(): void {
    this.ready = false;
    this.suppressForJump();
    this.observer.disconnect();
    this.nodes.clear();
    this.nearby.clear();
  }

  suppressForJump(): void {
    const now = performance.now();
    this.suppressUntil = now + JUMP_SETTLE_MS;
    this.deactivate(now);
  }

  dispose(): void {
    this.deactivate(performance.now());
    this.observer.disconnect();
    this.listeners.abort();
    window.clearInterval(this.timer);
  }

  private deactivate(now: number): void {
    this.inactiveSince ??= now;
    this.lastSample = undefined;
    for (const block of this.unfinished) clearCoverage(block);
    this.unfinished.clear();
    this.finishSpan();
  }

  private sample(): void {
    const now = performance.now();
    if (!this.ready || document.hidden || !document.hasFocus() || now < this.suppressUntil
        || now - this.lastInputAt >= IDLE_MS
        || document.querySelector('dialog[open], [role="dialog"]')) {
      this.deactivate(now);
      return;
    }
    if (this.inactiveSince !== undefined && now - this.inactiveSince >= REARM_MS) {
      for (const block of this.locked) {
        block.locked = false;
        block.absentSince = undefined;
      }
      this.locked.clear();
    }
    this.inactiveSince = undefined;
    if (this.lastSample !== undefined && now - this.lastSample > SAMPLE_MS * 2) {
      for (const block of this.unfinished) block.pending.clear();
      this.finishSpan();
    }
    this.lastSample = now;

    const viewport = readableViewport(this.root);
    const overlays = this.overlays.filter((element) => {
      const position = getComputedStyle(element).position;
      return position === "fixed" || position === "sticky";
    }).map((element) => element.getBoundingClientRect());
    const candidates = new Set([...this.nearby.keys(), ...this.locked]);
    let readable = false;
    for (const block of candidates) {
      const regions = block.nodes.map(regionFor);
      const seen = regions.some((region) => visibleArea(region.rect, viewport, overlays, region.clip) > 0);
      readable ||= seen;
      if (block.locked) {
        if (!seen) block.absentSince ??= now;
        if (block.absentSince === undefined || now - block.absentSince < REARM_MS) {
          if (seen) block.absentSince = undefined;
          continue;
        }
        block.locked = false;
        block.absentSince = undefined;
        this.locked.delete(block);
      }
      if (!seen) {
        block.pending.clear();
        continue;
      }
      this.unfinished.add(block);
      if (this.qualify(block, regions, viewport, overlays, now)) {
        block.locked = true;
        clearCoverage(block);
        this.unfinished.delete(block);
        this.locked.add(block);
        this.record({
          ...this.subject, type: "block_read", eventId: crypto.randomUUID(), occurredAt: Date.now(),
          sectionId: block.sectionId, sectionIndex: block.sectionIndex, sectionType: block.sectionType,
          charCount: block.charCount, ruleVersion: 1
        });
      }
    }
    if (readable) this.sampleSpan(now);
    else this.finishSpan();
  }

  private qualify(block: Block, regions: Region[], viewport: Rect, overlays: Rect[], now: number): boolean {
    const viewWidth = viewport.right - viewport.left;
    const viewHeight = viewport.bottom - viewport.top;
    if (viewWidth <= 0 || viewHeight <= 0) return false;
    const first = regions[0].rect;
    const relative = regions.map(({ rect, clip }) => [
      rect.right - rect.left, rect.bottom - rect.top,
      clip?.left === undefined ? rect.left - first.left : 0, rect.top - first.top
    ].map(Math.round));
    const layout = JSON.stringify([Math.round(viewWidth), Math.round(viewHeight), relative]);
    if (layout !== block.layout) {
      clearCoverage(block);
      block.layout = layout;
    }
    const total = regions.reduce((sum, { rect }) => sum + area(rect), 0);
    if (total === 0) return false;
    const top = Math.min(...regions.map(({ rect }) => rect.top));
    const bottom = Math.max(...regions.map(({ rect }) => rect.bottom));
    if (bottom - top <= viewHeight && regions.every(({ rect }) => rect.right - rect.left <= viewWidth)) {
      const visible = regions.reduce((sum, { rect, clip }) => sum + visibleArea(rect, viewport, overlays, clip), 0);
      return dwell(block, "whole", visible / total >= VISIBLE_SHARE, now);
    }
    const width = Math.max(1, viewWidth / 2);
    const height = Math.max(1, viewHeight / 2);
    const visibleKeys = new Set<string>();
    for (const [index, { rect, clip }] of regions.entries()) {
      const visibleRect = intersect(clip ? intersect(rect, clip) : rect, viewport);
      if (!area(visibleRect)) continue;
      const firstRow = Math.floor((visibleRect.top - rect.top) / height);
      const firstColumn = Math.floor((visibleRect.left - rect.left) / width);
      for (let row = firstRow, y = rect.top + row * height; y < visibleRect.bottom; row++, y = rect.top + row * height) {
        for (let column = firstColumn, x = rect.left + column * width; x < visibleRect.right; column++, x = rect.left + column * width) {
          const key = `${index}:${row}:${column}`;
          if (block.covered.has(key)) continue;
          const tile = { top: y, left: x, bottom: Math.min(y + height, rect.bottom), right: Math.min(x + width, rect.right) };
          const tileArea = area(tile);
          const visible = visibleArea(tile, viewport, overlays, clip) / tileArea >= VISIBLE_SHARE;
          if (!visible) continue;
          visibleKeys.add(key);
          if (dwell(block, key, true, now)) {
            block.covered.add(key);
            block.coveredArea += tileArea;
          }
        }
      }
    }
    for (const key of block.pending.keys()) {
      if (!visibleKeys.has(key)) block.pending.delete(key);
    }
    return block.coveredArea / total >= LONG_BLOCK_SHARE;
  }

  private sampleSpan(now: number): void {
    const wallTime = Date.now();
    if (this.span) {
      const endAt = this.span.endAt + Math.round(now - this.span.lastSample);
      if (Math.abs(endAt - wallTime) < 1000) {
        this.span.lastSample = now;
        this.span.endAt = endAt;
        if (endAt - this.span.startAt < SPAN_MS) return;
        const cutoff = this.span.startAt + SPAN_MS;
        this.emitSpan(this.span.startAt, cutoff);
        this.span = { startAt: cutoff, endAt, lastSample: now };
        return;
      }
      this.finishSpan();
    }
    this.span = { startAt: wallTime, endAt: wallTime, lastSample: now };
  }

  private finishSpan(): void {
    if (this.span) this.emitSpan(this.span.startAt, this.span.endAt);
    this.span = undefined;
  }

  private emitSpan(startAt: number, endAt: number): void {
    if (endAt <= startAt) return;
    this.record({ ...this.subject, type: "active_span", eventId: crypto.randomUUID(), startAt, endAt });
  }
}

function clearCoverage(block: Block): void {
  block.pending.clear();
  block.covered.clear();
  block.coveredArea = 0;
}

function dwell(block: Block, key: string, visible: boolean, now: number): boolean {
  if (!visible) {
    block.pending.delete(key);
    return false;
  }
  const enteredAt = block.pending.get(key);
  if (enteredAt === undefined) {
    block.pending.set(key, now);
    return false;
  }
  if (now - enteredAt < DWELL_MS) return false;
  block.pending.delete(key);
  return true;
}

function readableViewport(root: HTMLElement): Rect {
  const bounds = root.getBoundingClientRect();
  return { top: 0, left: Math.max(0, bounds.left), right: Math.min(window.innerWidth, bounds.right), bottom: window.innerHeight };
}

function regionFor(element: HTMLElement): Region {
  const bounds = element.getBoundingClientRect();
  if (element.tagName !== "TABLE") return { rect: bounds };
  // Reader tables scroll inside the top-level table element.
  const left = bounds.left + element.clientLeft;
  const top = bounds.top + element.clientTop;
  const rect = { left: left - element.scrollLeft, top: top - element.scrollTop,
    right: left - element.scrollLeft + element.scrollWidth, bottom: top - element.scrollTop + element.scrollHeight };
  return { rect, clip: { left, top, right: left + element.clientWidth, bottom: top + element.clientHeight } };
}

function area(rect: Rect): number {
  return Math.max(0, rect.right - rect.left) * Math.max(0, rect.bottom - rect.top);
}

function intersect(a: Rect, b: Rect): Rect {
  return { left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) };
}

function visibleArea(rect: Rect, viewport: Rect, overlays: Rect[], clip?: Rect): number {
  const visible = intersect(clip ? intersect(rect, clip) : rect, viewport);
  if (!area(visible)) return 0;
  let pieces = [visible];
  for (const overlay of overlays) {
    pieces = pieces.flatMap((piece) => {
      const overlap = intersect(piece, overlay);
      if (!area(overlap)) return [piece];
      return [
        { ...piece, bottom: overlap.top },
        { ...piece, top: overlap.bottom },
        { ...piece, right: overlap.left, top: overlap.top, bottom: overlap.bottom },
        { ...piece, left: overlap.right, top: overlap.top, bottom: overlap.bottom }
      ].filter((rect) => area(rect) > 0);
    });
  }
  return pieces.reduce((sum, piece) => sum + area(piece), 0);
}
